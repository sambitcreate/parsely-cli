import puppeteer from 'puppeteer-core';
import * as cheerio from 'cheerio';
import OpenAI from 'openai';
import { z } from 'zod';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  assertSafePublicUrl,
  isValidUrl,
  isoToMinutes,
  loadConfig,
  normalizeRecipeUrl,
  sanitizeTerminalText,
} from '../utils/helpers.js';
import { extractPageText, walkPage, type PageNode } from './page-text.js';
import { startBrowserProxy, type BrowserProxy } from '../utils/browser-proxy.js';
import { safePublicFetchWithRedirects, UnsafeRedirectError } from '../utils/ssrf.js';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface NutritionInfo {
  calories?: string | null;
  fatContent?: string | null;
  proteinContent?: string | null;
  carbohydrateContent?: string | null;
  fiberContent?: string | null;
  sugarContent?: string | null;
  sodiumContent?: string | null;
}

export interface RecipeVideoMetadata {
  name?: string | null;
  description?: string | null;
  url?: string | null;
  contentUrl?: string | null;
  embedUrl?: string | null;
  thumbnailUrl?: string | null;
  duration?: string | null;
  uploadDate?: string | null;
}

export type RecipeInstruction =
  | string
  | { section?: string; text?: string; itemListElement?: Array<{ text?: string }> };

export interface Recipe {
  id?: string;
  recipeId?: string;
  name?: string;
  description?: string;
  prepTime: number;
  cookTime: number;
  totalTime: number;
  /** 0 when unknown. */
  servings: number;
  recipeIngredient?: string[];
  /** The section of each `recipeIngredient` row, or undefined for a row outside one. */
  ingredientRowSections?: Array<string | undefined>;
  recipeInstructions?: RecipeInstruction[];
  originalUrl?: string;
  imageUrl?: string;
  nutrition?: NutritionInfo | null;
  tags?: string[];
  rating?: number | null;
  reviewCount?: number | null;
  yieldText?: string | null;
  yieldQuantity?: number | null;
  yieldUnit?: string | null;
  /** Section names only. They do not say which rows belong to them. */
  ingredientSections?: string[];
  instructionSections?: string[];
  video?: RecipeVideoMetadata | null;
  createdAt?: string;
  saved?: boolean;
  isPrivate?: boolean;
  folderId?: string | null;
  notes?: string | null;
  personalNotes?: string | null;
  /** Identifies this version of the text; `edit` needs it to replace lists. */
  revision?: string;
  /** True when Parsely shortened the recipe to fit its response limits. */
  truncated?: boolean;
  source: 'browser' | 'ai' | 'cloud' | 'cookbook';
}

export type ScrapePhase = 'browser' | 'parsing' | 'ai' | 'cloud' | 'done' | 'error';

export interface ScrapeStatus {
  phase: ScrapePhase;
  message: string;
  recipe?: Recipe;
}

const DEFAULT_BROWSER_ARGS = [
  '--disable-blink-features=AutomationControlled',
] as const;

const SANDBOX_DISABLED_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
] as const;

const BROWSER_SANDBOX_ERROR_PATTERN =
  /no usable sandbox|without --no-sandbox is not supported|suid sandbox|failed to move to new namespace/i;

/**
 * Build Chromium launch arguments.
 * Keeps the native OS sandbox enabled by default; callers in restricted
 * containers may opt out explicitly via PARSELY_DISABLE_BROWSER_SANDBOX=1.
 */
export function buildBrowserArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env['PARSELY_DISABLE_BROWSER_SANDBOX'] === '1') {
    return [...DEFAULT_BROWSER_ARGS, ...SANDBOX_DISABLED_ARGS];
  }

  return [...DEFAULT_BROWSER_ARGS];
}

export function isBrowserSandboxError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return BROWSER_SANDBOX_ERROR_PATTERN.test(message);
}

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

const PAGE_TIMEOUT_MS = 20_000;
const NETWORK_IDLE_TIMEOUT_MS = 5_000;
const AI_TIMEOUT_MS = 30_000;
const AI_SOURCE_LIMIT = 120_000;
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

const STARTUP_BROWSER_ENV_PATHS = [
  process.env['PUPPETEER_EXECUTABLE_PATH'],
  process.env['CHROME_PATH'],
];

/* ------------------------------------------------------------------ */
/*  JSON-LD helpers                                                    */
/* ------------------------------------------------------------------ */

type JsonLdNode = Record<string, unknown>;

/** Collect every Recipe, in page order, and the nodes others refer to by `@id`. */
function collectJsonLd(scripts: string[]): { recipes: JsonLdNode[]; nodesById: Map<string, JsonLdNode> } {
  const recipes: JsonLdNode[] = [];
  const nodesById = new Map<string, JsonLdNode>();
  const sizesById = new Map<string, number>();

  for (const raw of scripts) {
    let data: unknown;
    try {
      data = parseJsonLd(raw);
    } catch {
      continue;
    }

    const candidates: unknown[] = [data];
    const seen = new WeakSet<object>();

    // Use an index-based loop because nested JSON-LD nodes are pushed as we go.
    for (let i = 0; i < candidates.length; i++) {
      const obj = candidates[i];
      if (Array.isArray(obj)) {
        for (const item of obj) candidates.push(item);
        continue;
      }

      if (!isRecord(obj) || seen.has(obj)) {
        continue;
      }

      seen.add(obj);

      if (isRecipeType(obj['@type'])) {
        recipes.push(obj);
      }

      // References repeat the `@id` with little else, so keep the largest node.
      const id = obj['@id'];
      const size = Object.keys(obj).length;
      if (typeof id === 'string' && size > (sizesById.get(id) ?? 0)) {
        nodesById.set(id, obj);
        sizesById.set(id, size);
      }

      if (obj['@graph']) {
        candidates.push(obj['@graph']);
      }

      for (const item of Object.values(obj)) candidates.push(item);
    }
  }

  return { recipes, nodesById };
}

function toList(value: unknown): unknown[] {
  return (Array.isArray(value) ? value : [value]).filter(Boolean);
}

function textWords(text: string): string[] {
  return text
    .replace(/[¼-¾⅐-⅞]/gu, ' $&')
    .normalize('NFKD')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Pick the recipe the page is about. Related recipes and sub-recipes can be
 * longer, so a name in the page titles counts for more than the number of rows,
 * and complete recipes are compared by rows only when they share a name.
 */
function pickRecipe(recipes: JsonLdNode[], pageTitles: string[]): JsonLdNode | null {
  const titles = pageTitles.map((title) => ` ${textWords(title.slice(0, 1_000)).join(' ')} `);
  let best: { recipe: JsonLdNode; name: string; rank: number; rows: number } | null = null;

  for (const recipe of recipes) {
    const ingredients = toList(recipe.recipeIngredient ?? recipe.ingredients).length;
    const steps = stepRows(recipe.recipeInstructions).length;
    const rows = ingredients + steps;
    const complete = ingredients > 0 && steps > 0;
    const name = textWords(normalizeText(recipe.name) ?? '').join(' ');
    const named = name !== '' && titles.some((title) => title.includes(` ${name} `));
    const rank = (rows > 0 ? 4 : 0) + (named ? 2 : 0) + (complete ? 1 : 0);

    if (
      !best
      || rank > best.rank
      || (rank === best.rank && rows > best.rows && (!complete || name === best.name))
    ) {
      best = { recipe, name, rank, rows };
    }
  }

  return best?.recipe ?? null;
}

/**
 * Find the Recipe object in the JSON-LD script blocks. With several, prefer one
 * named in `pageTitles`, then one with both ingredients and steps, then the first.
 * Handles direct Recipe type, @graph arrays, and nested lists.
 */
export function findRecipeJson(scripts: string[], pageTitles: string[] = []): Record<string, unknown> | null {
  return pickRecipe(collectJsonLd(scripts).recipes, pageTitles);
}

function findPageTitles($: cheerio.CheerioAPI): string[] {
  return [
    $('title').first().text(),
    $('meta[property="og:title"]').first().attr('content') ?? '',
    $('h1').first().text(),
  ];
}

function toPublicUrl(value: unknown, pageUrl?: string): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const { href } = new URL(value.trim(), pageUrl);
    return isValidUrl(href) ? href : undefined;
  } catch {
    return undefined;
  }
}

/** Follow an `@id` reference to the node it names. */
function resolveNode(value: unknown, nodesById: Map<string, JsonLdNode>): unknown {
  const id = isRecord(value) ? value['@id'] : undefined;
  return (typeof id === 'string' && nodesById.get(id)) || value;
}

/** Find the first public image address in a schema.org `image` value. */
function findImageUrl(
  value: unknown,
  nodesById: Map<string, JsonLdNode>,
  pageUrl?: string,
): string | undefined {
  for (const item of toList(value)) {
    const node = resolveNode(item, nodesById);
    const [address] = toList(isRecord(node) ? node.url ?? node.contentUrl : node);
    const url = toPublicUrl(address, pageUrl);
    if (url) return url;
  }

  return undefined;
}

/** Find the first video with a public address in a schema.org `video` value. */
function findVideo(
  value: unknown,
  nodesById: Map<string, JsonLdNode>,
  pageUrl?: string,
): RecipeVideoMetadata | undefined {
  for (const item of toList(value)) {
    const node = resolveNode(item, nodesById);
    if (!isRecord(node)) continue;

    const video: RecipeVideoMetadata = {
      name: normalizeText(node.name) ?? null,
      description: normalizeText(node.description) ?? null,
      url: toPublicUrl(node.url, pageUrl) ?? null,
      contentUrl: toPublicUrl(node.contentUrl, pageUrl) ?? null,
      embedUrl: toPublicUrl(node.embedUrl, pageUrl) ?? null,
      thumbnailUrl: findImageUrl(node.thumbnailUrl, nodesById, pageUrl) ?? null,
      duration: normalizeText(node.duration) ?? null,
      uploadDate: normalizeText(node.uploadDate) ?? null,
    };
    if (video.contentUrl || video.url || video.embedUrl) return video;
  }

  return undefined;
}

function findPageImage($: cheerio.CheerioAPI, pageUrl?: string): string | undefined {
  return findImageUrl($('meta[property="og:image"]').first().attr('content'), new Map(), pageUrl);
}

export function containsBrowserChallenge(html: string): boolean {
  return html.includes('cf_chl') ||
    html.includes('window._cf_chl_opt') ||
    html.includes('cf-mitigated');
}

/** Without line ends, which `^` also matches: taking them too would be slow on long runs. */
const INLINE_SPACE = String.raw`[^\S\r\n\u2028\u2029]`;
const SCALE_MARKER = new RegExp(`(^|\\()${INLINE_SPACE}*[123]x${INLINE_SPACE}?[-–—]${INLINE_SPACE}+`, 'gimu');

/**
 * Remove what recipe plugins leave behind: "((100 g))", "(, divided)", and scale
 * markers such as "2x - 1 cup". "2x-4 inch strip" and "1) Mix" stay as they are.
 */
export function tidyRecipeText(input: string): string {
  const text = input
    .replace(SCALE_MARKER, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\( ?,[ ,]*/g, '(');

  const removed = new Set<number>();
  const open: number[] = [];
  let lastMatchedClose = -2;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') {
      open.push(i);
    } else if (text[i] === ')') {
      const start = open.pop();
      if (start === undefined) {
        // A second ")" after a complete pair. A lone one is "1)" or ":)".
        if (lastMatchedClose === i - 1) removed.add(i);
        continue;
      }
      lastMatchedClose = i;
      if (text[start + 1] === '(') removed.add(start).add(i);
    }
  }
  for (const start of open) {
    if (text[start + 1] === '(') removed.add(start);
  }

  return text.split('').filter((_char, index) => !removed.has(index)).join('').trim();
}

/** No single text in a recipe is this long, and reading one takes time. */
const TEXT_LIMIT = 20_000;
const BLOCK_ELEMENTS = 'br, p, div, li, ul, ol, tr, h1, h2, h3, h4, h5, h6';

/** The text of a value, which may be HTML, with a line for each block in it. */
function readLines(value: unknown): string[] {
  if (typeof value !== 'string') return [];

  // Half of a character pair makes the HTML parser throw.
  let text = value.trim().slice(0, TEXT_LIMIT).replace(/\p{Surrogate}/gu, '');
  const hasTags = /<[a-z/!]/i.test(text);
  if (hasTags || text.includes('&')) {
    // The source of HTML is often wrapped in the middle of a sentence.
    const $ = cheerio.load(`<body>${hasTags ? text.replace(/\s+/g, ' ') : text}</body>`);
    $(BLOCK_ELEMENTS).before('\n').after('\n');
    text = $('body').text();
  }
  return sanitizeTerminalText(text.replace(/\r\n?/g, '\n')).split('\n').filter((line) => line.trim());
}

function normalizeText(value: unknown): string | undefined {
  return tidyRecipeText(readLines(value).join('\n')) || undefined;
}

/** Some pages give a whole list as one text, with a line or paragraph for each row. */
function splitSoleText(value: unknown): string[] | undefined {
  const [text, ...others] = toList(value);
  if (typeof text !== 'string' || others.length > 0) return undefined;
  return readLines(text).map(tidyRecipeText).filter(Boolean);
}

function normalizeSectionName(value: unknown): string | undefined {
  const name = normalizeText(value)?.replace(/\s*:$/u, '');
  return name && !/^ingredients?$/iu.test(name) ? name : undefined;
}

/** Put the heading of a step before its text, unless the text repeats it or it only counts. */
function withStepName(name: string | undefined, text: string): string {
  const words = textWords(name ?? '').join(' ');
  if (!name || /^(?:(?:\p{L}+ )?\d+)?$/u.test(words) || textWords(text).join(' ').includes(words)) return text;
  return /[.:!?]$/.test(name) ? `${name} ${text}` : `${name}: ${text}`;
}

interface StepRow {
  text: string;
  section?: string;
}

const MAX_STEP_DEPTH = 10;

/** Every step in a schema.org `recipeInstructions` value, with the name of the HowToSection around it. */
function stepRows(value: unknown, section?: string, depth = 0): StepRow[] {
  if (depth > MAX_STEP_DEPTH) return [];
  if (Array.isArray(value)) return value.flatMap((item) => stepRows(item, section, depth + 1));
  if (!isRecord(value)) {
    const text = normalizeText(value);
    return text ? [{ text, section }] : [];
  }

  const isSection = schemaTypeNames(value['@type']).includes('howtosection');
  const within = isSection ? normalizeSectionName(value.name) ?? section : section;
  const text = normalizeText(value.text);
  const rows = [
    ...(text ? [{ text, section: within }] : []),
    ...stepRows(value.itemListElement ?? value.item, within, depth + 1),
  ];
  if (isSection) return rows;

  const name = normalizeText(value.name);
  const [first, ...rest] = rows;
  if (first) return [{ ...first, text: withStepName(name, first.text) }, ...rest];
  return name ? [{ text: name, section }] : [];
}

function normalizeInstructions(value: unknown): RecipeInstruction[] | undefined {
  const lines = splitSoleText(value);
  const steps = lines
    ? lines.map((line) => (lines.length > 1 ? line.replace(/^\d{1,2}[.)]\s+/, '') : line))
    : stepRows(value).map((row) => (row.section ? row : row.text));

  return steps.length > 0 ? steps : undefined;
}

function parseTimeField(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 100) return 0;
    const mins = isoToMinutes(trimmed);
    if (mins >= 0) return mins;

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return Math.max(0, Math.round(numeric));

    const days = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:d|day|days)\b/iu);
    const hours = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/iu);
    const minutes = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/iu);
    const seconds = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/iu);
    const total = days * 1440 + hours * 60 + minutes + seconds / 60;
    return total > 0 ? Math.ceil(total) : 0;
  }
  return 0;
}

function parseDurationPart(value: string, pattern: RegExp): number {
  const match = value.match(pattern);
  if (!match) return 0;

  const parsed = Number.parseFloat(match[1] ?? '0');
  return Number.isFinite(parsed) ? parsed : 0;
}

const NUMBER = String.raw`(?<![\d.])\d{1,5}(?:\.\d{1,3})?(?:\s?[¼½¾⅓⅔⅛]|\s\d/\d)?`;
const SIZE_UNIT = String.raw`(?:\s?["″”]|-?in\b|[\s-]?(?:inch(?:es)?|cm|mm|px|pixels?|kg|g|grams?|ml|oz|ounces?|lbs?|pounds?)\b)`;
const DIMENSIONS = new RegExp(`${NUMBER}${SIZE_UNIT}?-?(?:\\s?(?:[x×]|by)\\s?${NUMBER}${SIZE_UNIT}?)+`, 'giu');
const SIZES = new RegExp(
  `${DIMENSIONS.source}|${NUMBER}(?:-?\\s?(?:[-–]|to|or)\\s?${NUMBER})?${SIZE_UNIT}`,
  'giu',
);

const FRACTIONS: Record<string, number> = {
  '½': 1 / 2, '1/2': 1 / 2, '⅓': 1 / 3, '1/3': 1 / 3, '⅔': 2 / 3, '2/3': 2 / 3, '¼': 1 / 4, '1/4': 1 / 4, '¾': 3 / 4, '3/4': 3 / 4,
};
const FRACTION = String.raw`[½⅓⅔¼¾]|[123]/[234](?!\d)`;
const COUNT = new RegExp(
  String.raw`(?<![\d.-])(?:(?<only>${FRACTION})|(?<whole>\d+(?:\.\d+)?)(?:\s?(?<part>${FRACTION}))?)`
  + String.raw`(?<dozen>(?:\s?(?:[-–]|to|or)\s?\d+)?\s?dozen\b)?`,
  'iu',
);

/** Read how many a recipe makes. Returns 0 when it does not say. */
export function parseServings(value: unknown): number {
  if (Array.isArray(value)) {
    const counts = value.map((item) => ({ item, count: parseServings(item) })).filter(({ count }) => count > 0);
    const people = counts.find(({ item }) => /\b(?:servings?|serves|people|persons?)\b/i.test(findYieldText(item) ?? ''));
    return (people ?? counts[0])?.count ?? 0;
  }
  if (isRecord(value)) return parseServings(value.value ?? value.minValue);

  const text = (typeof value === 'number' ? String(value) : normalizeText(value) ?? '')
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '');
  // "one 9-inch tart" and "1200 x 800" are sizes, not counts.
  const { whole, part, only, dozen } = text.replace(SIZES, ' ').match(COUNT)?.groups ?? {};
  const count = Number(whole ?? 0) + (FRACTIONS[part ?? only ?? ''] ?? 0);
  return Number.isFinite(count) ? count * (dozen ? 12 : 1) : 0;
}

/** The yield in words, such as "12 muffins". A bare number is only `servings`. */
function findYieldText(value: unknown): string | undefined {
  const texts = toList(value)
    .map((item) => normalizeText(
      isRecord(item) ? [item.value ?? item.minValue, item.unitText].filter(Boolean).join(' ') : item,
    ))
    .filter((text) => text && /\p{L}/u.test(text.replace(DIMENSIONS, '')));
  return texts.find((text) => parseServings(text) > 0) ?? texts[0];
}

function normalizeNutrition(value: unknown): NutritionInfo | null {
  if (!isRecord(value)) return null;
  const raw = value as Record<string, unknown>;

  const pick = (key: string): string | null => {
    const v = raw[key];
    if (typeof v === 'string') return normalizeText(v) ?? null;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (isRecord(v)) {
      const nested = v['value'];
      if (typeof nested === 'string') return normalizeText(nested) ?? null;
      if (typeof nested === 'number' && Number.isFinite(nested)) return String(nested);
    }
    return null;
  };

  const info: NutritionInfo = {
    calories: pick('calories'),
    fatContent: pick('fatContent'),
    proteinContent: pick('proteinContent'),
    carbohydrateContent: pick('carbohydrateContent'),
    fiberContent: pick('fiberContent'),
    sugarContent: pick('sugarContent'),
    sodiumContent: pick('sodiumContent'),
  };

  const hasAny = Object.values(info).some(Boolean);
  return hasAny ? info : null;
}

function recipeYield(recipe: Record<string, unknown>): unknown {
  return recipe.recipeYield ?? recipe.yield ?? recipe.servings;
}

function normalizeRecipePayload(
  recipe: Record<string, unknown>,
  source: Recipe['source'],
): Recipe {
  const ingredientSource = recipe.recipeIngredient ?? recipe.ingredients;
  const recipeIngredient = splitSoleText(ingredientSource) ?? toList(ingredientSource)
    .map((item) => normalizeText(item))
    .filter((item): item is string => Boolean(item));

  const prepTime = parseTimeField(recipe.prepTime);
  const cookTime = parseTimeField(recipe.cookTime);
  const totalTime = parseTimeField(recipe.totalTime) ||
    (prepTime || cookTime ? prepTime + cookTime : 0);

  return {
    name: normalizeText(recipe.name),
    description: normalizeText(recipe.description),
    prepTime,
    cookTime,
    totalTime,
    servings: parseServings(recipeYield(recipe)),
    recipeIngredient: recipeIngredient.length > 0 ? recipeIngredient : undefined,
    recipeInstructions: normalizeInstructions(recipe.recipeInstructions),
    nutrition: normalizeNutrition(recipe.nutrition),
    source,
  };
}

function normalizeBrowserRecipe(recipe: Record<string, unknown>): Recipe {
  return normalizeRecipePayload(recipe, 'browser');
}

export function normalizeAiRecipe(recipe: Record<string, unknown>): Recipe {
  return normalizeRecipePayload(recipe, 'ai');
}

function hasRecipeContent(recipe: Recipe): boolean {
  return Boolean(
    recipe.name ||
      recipe.description ||
      recipe.prepTime ||
      recipe.cookTime ||
      recipe.totalTime ||
      recipe.recipeIngredient?.length ||
      recipe.recipeInstructions?.length,
  );
}

function hasUsableBrowserRecipe(recipe: Recipe): boolean {
  return Boolean(
    (recipe.name || recipe.description) &&
      (recipe.recipeIngredient?.length || recipe.recipeInstructions?.length),
  );
}

/** Ingredient lists of WP Recipe Maker, Tasty Recipes, and Mediavine Create. */
const INGREDIENT_LISTS = '.wprm-recipe-ingredients-container, .tasty-recipes-ingredients, .mv-create-ingredients';

interface IngredientRow {
  text: string;
  section?: string;
}

/**
 * Recipe data has no ingredient sections, so read them from the page. Returns
 * them only if every row of a list on the page is the same ingredient.
 */
function findIngredientRowSections(
  $: cheerio.CheerioAPI,
  ingredients: string[],
): Array<string | undefined> | undefined {
  const lists = new Set<unknown>($(INGREDIENT_LISTS).toArray());
  if (lists.size === 0) return undefined;

  const groups = new Set<unknown>($('.wprm-recipe-ingredient-group').toArray());
  const wanted = ingredients.map((ingredient) => [...new Set(textWords(ingredient))]);
  let found: Array<string | undefined> | undefined;
  let rows: IngredientRow[] | null = null;
  let section: string | undefined;
  let line: { text: string; bold: boolean } | null = null;
  let boldDepth = 0;

  const isWanted = (row: IngredientRow, index: number) => {
    const words = new Set(textWords(row.text));
    return wanted[index]!.every((word) => words.has(word));
  };

  // One pass, because lists and rows can sit inside each other.
  walkPage($.root()[0] as PageNode, (node) => {
    if (found || node.type === 'script' || node.type === 'style') return false;

    if (!rows) {
      if (!lists.has(node)) return;
      const listRows: IngredientRow[] = [];
      rows = listRows;
      section = undefined;
      return () => {
        rows = null;
        if (listRows.length === wanted.length && listRows.some((row) => row.section) && listRows.every(isWanted)) {
          found = listRows.map((row) => row.section);
        }
      };
    }

    if (line) {
      if (node.type === 'text') {
        line.text += node.data ?? '';
        if (boldDepth === 0 && node.data?.trim()) line.bold = false;
      } else if (node.name === 'strong' || node.name === 'b') {
        boldDepth += 1;
        return () => { boldDepth -= 1; };
      }
      return;
    }

    if (groups.has(node)) section = undefined;
    if (!/^(?:h[2-6]|li|p)$/.test(node.name ?? '')) return;

    const current = { text: '', bold: true };
    line = current;
    return () => {
      line = null;
      const text = current.text.replace(/\s+/g, ' ').trim();
      if (node.name === 'li') {
        if (text) rows?.push({ text, section });
      } else if (node.name !== 'p' || (text && (current.bold || text.endsWith(':')))) {
        section = normalizeSectionName(text);
      }
    };
  });

  return found;
}

function sectionNames(sections: Array<string | undefined>): string[] | undefined {
  const names = [...new Set(sections.filter((section): section is string => Boolean(section)))];
  return names.length > 0 ? names : undefined;
}

/** `pageUrl` resolves relative image addresses; a local file has none. */
export function extractRecipeFromHtml(html: string, pageUrl?: string): Recipe | null {
  const $ = cheerio.load(html);
  const scripts: string[] = [];

  $('script').each((_index, element) => {
    const type = ($(element).attr('type') ?? '').toLowerCase();
    if (!type.includes('ld+json')) {
      return;
    }

    const text = $(element).text();
    if (text) scripts.push(text);
  });

  const { recipes, nodesById } = collectJsonLd(scripts);
  const recipe = pickRecipe(recipes, recipes.length > 1 ? findPageTitles($) : []);
  if (!recipe) return null;

  const normalized = normalizeBrowserRecipe(recipe);
  const ingredientRowSections = findIngredientRowSections($, normalized.recipeIngredient ?? []);

  return {
    ...normalized,
    yieldText: findYieldText(recipeYield(recipe)),
    video: findVideo(recipe.video, nodesById, pageUrl),
    ingredientRowSections,
    ingredientSections: sectionNames(ingredientRowSections ?? []),
    instructionSections: sectionNames(
      (normalized.recipeInstructions ?? []).map((step) => (typeof step === 'string' ? undefined : step.section)),
    ),
    imageUrl: findImageUrl(recipe.image, nodesById, pageUrl) ?? findPageImage($, pageUrl),
  };
}

/* ------------------------------------------------------------------ */
/*  Chrome detection                                                   */
/* ------------------------------------------------------------------ */

const CHROME_PATHS = [
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

const CHROME_PATH_BINARIES = [
  'google-chrome-stable',
  'google-chrome',
  'chromium-browser',
  'chromium',
  'chrome',
  'chrome.exe',
  'msedge',
  'msedge.exe',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Parse a JSON-LD block, cutting it out of comment or CDATA markers if needed. */
function parseJsonLd(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    const text = raw.match(/^[^[{]*<!\[CDATA\[([\s\S]*)\]\]>/u)?.[1] ?? raw;
    const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
    return JSON.parse(text.slice(Math.max(0, text.search(/[[{]/u)), end + 1));
  }
}

function schemaTypeNames(value: unknown): string[] {
  if (typeof value === 'string') {
    const normalized = value.trim().split(/[/#]/).pop()?.toLowerCase();
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => schemaTypeNames(item));
  }

  return [];
}

function isRecipeType(value: unknown): boolean {
  return schemaTypeNames(value).includes('recipe');
}

async function findExecutableOnPath(names: string[]): Promise<string | null> {
  const pathEntries = process.env['PATH']?.split(delimiter).filter(Boolean) ?? [];

  for (const directory of pathEntries) {
    for (const name of names) {
      const candidate = join(directory, name);
      try {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Try the next candidate.
      }
    }
  }

  return null;
}

export async function findChrome(
  envPaths: ReadonlyArray<string | undefined> = STARTUP_BROWSER_ENV_PATHS,
): Promise<string | null> {
  const trustedEnvPaths = envPaths.filter(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0 && isAbsolute(candidate),
  );
  const candidates = [
    ...trustedEnvPaths,
    ...CHROME_PATHS,
  ];

  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try the next well-known location.
    }
  }

  return findExecutableOnPath(CHROME_PATH_BINARIES);
}

function createAbortError(): Error {
  const error = new Error('Scrape aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

async function configurePage(page: Awaited<ReturnType<Awaited<ReturnType<typeof puppeteer.launch>>['newPage']>>) {
  await page.setUserAgent(BROWSER_USER_AGENT);
  await page.setExtraHTTPHeaders({ 'accept-language': 'en-US,en;q=0.9' });
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    Object.defineProperty(navigator, 'plugins', {
      get: () => Object.assign([{}, {}, {}], { length: 3, refresh: () => {} }),
    });
  });
}

function createTimedSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();

  if (signal?.aborted) {
    controller.abort();
  }

  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

function formatTimeoutError(message: string, signal?: AbortSignal): Error {
  return signal?.aborted ? createAbortError() : new Error(message);
}

async function fetchPageHtml(url: string, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal);

  const { signal: timedSignal, cleanup } = createTimedSignal(signal, PAGE_TIMEOUT_MS);

  try {
    const { response } = await safePublicFetchWithRedirects(url, {
      headers: {
        'accept-language': 'en-US,en;q=0.9',
        'user-agent': BROWSER_USER_AGENT,
      },
      signal: timedSignal,
    });

    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Failed to load recipe page for AI fallback (${response.status})`);
    }

    return await response.text();
  } catch (error) {
    if (error instanceof UnsafeRedirectError) {
      throw error;
    }
    if (timedSignal.aborted) {
      throw formatTimeoutError('Timed out loading recipe page for AI fallback', signal);
    }

    throw error;
  } finally {
    cleanup();
  }
}

/* ------------------------------------------------------------------ */
/*  Scraping strategies                                                */
/* ------------------------------------------------------------------ */

async function scrapeWithBrowser(
  url: string,
  onStatus?: (status: ScrapeStatus) => void,
  signal?: AbortSignal,
): Promise<{ recipe: Recipe | null; html?: string }> {
  throwIfAborted(signal);
  const chromePath = await findChrome();
  if (!chromePath) return { recipe: null }; // No browser available – skip to AI

  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  let proxy: BrowserProxy | null = null;
  let settledHtml: string | undefined;
  let blockedNavigationError: UnsafeRedirectError | null = null;
  const onAbort = async () => {
    if (browser) {
      try {
        await browser.close();
      } catch {
        // Ignore close errors when aborting.
      }
    }
  };

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    proxy = await startBrowserProxy(signal);
    browser = await puppeteer.launch({
      headless: true,
      executablePath: chromePath,
      args: [...buildBrowserArgs(), ...proxy.args],
    });

    throwIfAborted(signal);
    const page = await browser.newPage();
    await configurePage(page);

    // The proxy keeps every connection off the local network. This check covers
    // this page only, and lets us say why a redirect was refused.
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      void (async () => {
        if (signal?.aborted) {
          try {
            await request.abort('aborted');
          } catch {
            // Ignore teardown errors when aborting.
          }
          return;
        }

        try {
          await assertSafePublicUrl(request.url(), signal);
          if (signal?.aborted) {
            await request.abort('aborted');
            return;
          }
          await request.continue();
        } catch (error) {
          if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            try {
              await request.abort('aborted');
            } catch {
              // Ignore teardown errors when aborting.
            }
            return;
          }

          if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
            blockedNavigationError ??= new UnsafeRedirectError(
              error instanceof Error ? error.message : 'Blocked navigation to unsafe URL',
            );
          }

          try {
            await request.abort('blockedbyclient');
          } catch {
            // Ignore teardown errors when aborting.
          }
        }
      })();
    });

    onStatus?.({ phase: 'browser', message: 'Loading recipe page…' });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS });
    if (blockedNavigationError) {
      throw blockedNavigationError;
    }

    await page.waitForNetworkIdle({ idleTime: 500, timeout: NETWORK_IDLE_TIMEOUT_MS }).catch(() => undefined);
    if (blockedNavigationError) {
      throw blockedNavigationError;
    }

    throwIfAborted(signal);
    const html = await page.content();

    if (containsBrowserChallenge(html)) {
      onStatus?.({ phase: 'browser', message: 'Browser challenge detected, retrying page parsing…' });
      await page.waitForFunction(
        () => !document.documentElement.outerHTML.includes('cf_chl'),
        { timeout: 5_000 },
      ).catch(() => undefined);
    }

    if (blockedNavigationError) {
      throw blockedNavigationError;
    }

    throwIfAborted(signal);
    settledHtml = await page.content();

    onStatus?.({ phase: 'parsing', message: 'Scanning recipe schema and JSON-LD blocks…' });
    return {
      recipe: extractRecipeFromHtml(settledHtml, page.url()),
      html: settledHtml,
    };
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw createAbortError();
    }

    if (blockedNavigationError) {
      throw blockedNavigationError;
    }

    if (error instanceof UnsafeRedirectError) {
      throw error;
    }

    const failureMessage = isBrowserSandboxError(error)
      ? 'Browser sandbox unavailable. In isolated containers, set PARSELY_DISABLE_BROWSER_SANDBOX=1. Preparing AI fallback…'
      : 'Browser extraction failed. Preparing AI fallback…';
    onStatus?.({ phase: 'browser', message: failureMessage });
    return { recipe: null, html: settledHtml };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (browser) {
      try {
        await browser.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
    await proxy?.close();
  }
}

const AI_SYSTEM_PROMPT =
  'You are a precise recipe extractor. Return strictly minified JSON with keys: ' +
  'name, description, prepTime, cookTime, totalTime, servings, recipeIngredient, recipeInstructions, nutrition. ' +
  'Units: time values in minutes as numbers (e.g. 30, not "PT30M"); servings as a single number, or null if the page does not say. ' +
  'recipeIngredient: array of plain strings (e.g. ["2 cups flour", "1 tsp salt"]). ' +
  'recipeInstructions: array of plain strings, one per step. ' +
  'nutrition: {calories, fatContent, proteinContent, carbohydrateContent, fiberContent, sugarContent, sodiumContent} ' +
  '(all optional strings, include units e.g. "25g", "500 calories"). Set nutrition to null if not available. ' +
  'If information is missing, use 0 for times and null for servings. ' +
  'Use only the provided page content. Do not invent data.';

/**
 * Shape contract for the JSON returned by the AI recipe extractor.
 *
 * The model may omit any field or answer null. When it does include a field,
 * we require the correct shape so `normalizeAiRecipe` can trust its input
 * instead of silently swallowing shape drift.
 * Unknown keys are allowed to survive minor prompt/model changes.
 */
export const aiRecipeSchema = z.object({
  name: z.string().nullish(),
  description: z.string().nullish(),
  prepTime: z.number().nullish(),
  cookTime: z.number().nullish(),
  totalTime: z.number().nullish(),
  servings: z.number().nullish(),
  recipeIngredient: z.array(z.string()).nullish(),
  recipeInstructions: z
    .array(
      z.union([
        z.string(),
        z.object({
          text: z.string().nullish(),
          itemListElement: z
            .array(z.object({ text: z.string().nullish() }))
            .nullish(),
        }),
      ]),
    )
    .nullish(),
  nutrition: z
    .object({
      calories: z.string().nullish(),
      fatContent: z.string().nullish(),
      proteinContent: z.string().nullish(),
      carbohydrateContent: z.string().nullish(),
      fiberContent: z.string().nullish(),
      sugarContent: z.string().nullish(),
      sodiumContent: z.string().nullish(),
    })
    .nullish(),
});

const nullableString = { type: ['string', 'null'] };
const NUTRITION_PROPERTIES = Object.fromEntries(
  Object.keys(aiRecipeSchema.shape.nutrition.unwrap().unwrap().shape).map((key) => [key, nullableString]),
);

/**
 * Structured-output schema sent to OpenAI. Strict mode needs every property
 * listed as required, so this is narrower than `aiRecipeSchema`, which still
 * validates the answer.
 */
const AI_RESPONSE_FORMAT: OpenAI.ResponseFormatJSONSchema = {
  type: 'json_schema',
  json_schema: {
    name: 'recipe',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        prepTime: { type: 'number' },
        cookTime: { type: 'number' },
        totalTime: { type: 'number' },
        servings: { type: ['number', 'null'] },
        recipeIngredient: { type: 'array', items: { type: 'string' } },
        recipeInstructions: { type: 'array', items: { type: 'string' } },
        nutrition: {
          anyOf: [
            {
              type: 'object',
              properties: NUTRITION_PROPERTIES,
              required: Object.keys(NUTRITION_PROPERTIES),
              additionalProperties: false,
            },
            { type: 'null' },
          ],
        },
      },
      required: Object.keys(aiRecipeSchema.shape),
      additionalProperties: false,
    },
  },
};

/** True when the API refused the request because of `response_format`. */
function rejectsResponseFormat(error: unknown): boolean {
  return error instanceof OpenAI.APIError
    && error.status === 400
    && (error.param?.startsWith('response_format') || /response_format|json_schema/i.test(error.message));
}

/**
 * Parse + validate the raw AI response content. Throws a clear error if the
 * content is not valid JSON or does not match the expected recipe shape.
 */
export function parseAiRecipeResponse(content: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    // Without a response format, models often wrap JSON in a Markdown code fence.
    parsed = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  } catch {
    throw new Error('AI response was invalid JSON');
  }

  const result = aiRecipeSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.join('.') || '<root>';
    throw new Error(`AI response shape mismatch at ${path}: ${issue?.message ?? 'unknown'}`);
  }

  return result.data as Record<string, unknown>;
}

export const DEFAULT_OPENAI_MODEL = 'gpt-6-luna';

/**
 * Model settings for the OpenAI fallback. PARSELY_OPENAI_MODEL lets users move
 * on when a model is retired without waiting for a release.
 */
export function getOpenAIModelOptions(env: NodeJS.ProcessEnv = process.env): {
  model: string;
  reasoning_effort?: 'none';
  temperature?: number;
} {
  const override = env['PARSELY_OPENAI_MODEL']?.trim();
  if (override && override !== DEFAULT_OPENAI_MODEL) {
    // Other models may reject these tuning parameters.
    return { model: override };
  }
  // Temperature is only accepted when reasoning is off.
  return { model: DEFAULT_OPENAI_MODEL, reasoning_effort: 'none', temperature: 0.2 };
}

/** Explain a retired or unavailable model instead of surfacing a bare 404. */
export function describeOpenAIError(error: unknown, model: string): unknown {
  if (error instanceof OpenAI.APIError && (error.code === 'model_not_found' || error.status === 404)) {
    return new Error(
      `OpenAI model "${model}" is not available to your API key. `
      + 'Set PARSELY_OPENAI_MODEL to another model, update Parsely CLI, or run `parsely login`.',
    );
  }
  return error;
}

export function createOpenAIClient(apiKey: string): OpenAI {
  return new OpenAI({
    apiKey,
    baseURL: OPENAI_BASE_URL,
  });
}

async function scrapeWithAI(url: string, pageSource: string, signal?: AbortSignal): Promise<Recipe> {
  throwIfAborted(signal);
  const { openaiApiKey } = loadConfig();
  if (!openaiApiKey || openaiApiKey === 'YOUR_API_KEY_HERE') {
    throw new Error(
      'No structured recipe data was found on this page. Run `parsely login` to parse it with Parsely, or set OPENAI_API_KEY (or add it to ~/.config/parsely/.env) to use your own OpenAI key.',
    );
  }

  const client = createOpenAIClient(openaiApiKey);
  const { signal: timedSignal, cleanup } = createTimedSignal(signal, AI_TIMEOUT_MS);
  const modelOptions = getOpenAIModelOptions();
  let response: OpenAI.Chat.Completions.ChatCompletion;

  const request: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
    ...modelOptions,
    messages: [
      {
        role: 'system',
        content: AI_SYSTEM_PROMPT,
      },
      {
        role: 'user',
        content:
          `Recipe URL: ${url}\n\n` +
          'Page content:\n' +
          pageSource,
      },
    ],
  };

  try {
    try {
      response = await client.chat.completions.create(
        { ...request, response_format: AI_RESPONSE_FORMAT },
        { signal: timedSignal },
      );
    } catch (error) {
      if (!rejectsResponseFormat(error)) throw error;
      // The model does not take this parameter. The prompt already asks for JSON.
      response = await client.chat.completions.create(request, { signal: timedSignal });
    }
  } catch (error) {
    if (timedSignal.aborted) {
      throw formatTimeoutError('AI recipe extraction timed out', signal);
    }

    throw describeOpenAIError(error, modelOptions.model);
  } finally {
    cleanup();
  }

  const content = response.choices[0]?.message?.content;
  if (!content) throw new Error('AI returned empty response');

  const recipe = normalizeAiRecipe(parseAiRecipeResponse(content));

  if (!hasRecipeContent(recipe)) {
    throw new Error('AI could not extract recipe data from the page');
  }

  return recipe;
}

/* ------------------------------------------------------------------ */
/*  Public orchestrator                                                */
/* ------------------------------------------------------------------ */

/**
 * Scrape a recipe from the given URL.
 * Tries Puppeteer-based browser scraping first, falls back to OpenAI.
 * Calls `onStatus` with progress updates so the TUI can reflect each phase.
 */
export async function scrapeRecipe(
  url: string,
  onStatus: (status: ScrapeStatus) => void,
  signal?: AbortSignal,
): Promise<Recipe> {
  const normalizedUrl = normalizeRecipeUrl(url);
  if (!normalizedUrl) {
    const error = new Error('Invalid URL. Please enter a valid http or https recipe URL.');
    onStatus({ phase: 'error', message: error.message });
    throw error;
  }

  try {
    await assertSafePublicUrl(normalizedUrl, signal);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw createAbortError();
    }

    const message = error instanceof Error ? error.message : 'Unknown error occurred';
    onStatus({ phase: 'error', message });
    throw error;
  }

  // Phase 1 – browser scraping
  onStatus({ phase: 'browser', message: 'Launching browser\u2026' });
  let browserResult: { recipe: Recipe | null; html?: string };
  try {
    browserResult = await scrapeWithBrowser(normalizedUrl, onStatus, signal);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw createAbortError();
    }

    if (error instanceof UnsafeRedirectError) {
      onStatus({ phase: 'error', message: error.message });
      throw error;
    }

    throw error;
  }

  if (browserResult.recipe && hasUsableBrowserRecipe(browserResult.recipe)) {
    onStatus({ phase: 'done', message: 'Recipe found!', recipe: browserResult.recipe });
    return browserResult.recipe;
  }

  // Phase 2 – AI fallback
  onStatus({ phase: 'ai', message: 'Falling back to AI scraper\u2026' });

  try {
    const html = browserResult.html?.trim() || await fetchPageHtml(normalizedUrl, signal);
    const aiResult = await scrapeWithAI(normalizedUrl, extractPageText(html, AI_SOURCE_LIMIT), signal);
    aiResult.imageUrl = findPageImage(cheerio.load(html), normalizedUrl);
    onStatus({ phase: 'done', message: 'Recipe extracted via AI!', recipe: aiResult });
    return aiResult;
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw createAbortError();
    }

    if (error instanceof UnsafeRedirectError) {
      onStatus({ phase: 'error', message: error.message });
      throw error;
    }

    if (browserResult.recipe && hasRecipeContent(browserResult.recipe)) {
      onStatus({
        phase: 'done',
        message: 'Partial recipe found. AI fallback was unavailable.',
        recipe: browserResult.recipe,
      });
      return browserResult.recipe;
    }

    const message = error instanceof Error ? error.message : 'Unknown error occurred';
    onStatus({ phase: 'error', message });
    throw error;
  }
}
