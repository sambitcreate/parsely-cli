import puppeteer, { TimeoutError, type LaunchOptions, type Page } from 'puppeteer-core';
import * as cheerio from 'cheerio';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  assertSafePublicUrl,
  getUrlHost,
  isValidUrl,
  isoToMinutes,
  normalizeRecipeUrl,
  sanitizeTerminalText,
} from '../utils/helpers.js';
import { startBrowserProxy, type BrowserProxy } from '../utils/browser-proxy.js';
import { CliError, EXIT_CODES } from '../utils/errors.js';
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
  source: 'browser' | 'cloud' | 'cookbook';
}

export type ScrapePhase = 'browser' | 'cloud' | 'done' | 'error';

export interface ScrapeStatus {
  phase: ScrapePhase;
  message: string;
  recipe?: Recipe;
}

/**
 * Why a page gave no recipe. `unreadable` is a file or a page that is too large,
 * and `blocked` is an address on a private network.
 */
export type ScrapeFailure =
  | 'invalid-link' | 'blocked' | 'unreachable' | 'missing' | 'refused' | 'unavailable' | 'timeout' | 'unreadable' | 'no-recipe';

/** A failure that may be gone in a while. */
const TRY_LATER_EXIT_CODE = 6;

export class ScrapeError extends CliError {
  readonly tryLater: boolean;
  /** True when Chrome might have read the page, but is not installed. */
  readonly chromeMissing: boolean;

  constructor(
    message: string,
    readonly reason: ScrapeFailure,
    { tryLater = false, chromeMissing = false }: { tryLater?: boolean; chromeMissing?: boolean } = {},
  ) {
    super(message, tryLater ? TRY_LATER_EXIT_CODE : EXIT_CODES.error);
    this.name = 'ScrapeError';
    this.tryLater = tryLater;
    this.chromeMissing = chromeMissing;
  }
}

/** Chrome did not start or could not open the page, which says nothing about the page itself. */
class ChromeError extends Error {}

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

/** Many sites let a program that says what it is through, and refuse one that only claims to be Chrome. */
const DOWNLOAD_USER_AGENT = 'Mozilla/5.0 (compatible; parsely-cli)';

const PAGE_TIMEOUT_MS = 20_000;
/** Some sites leave plain downloads hanging. Chrome gets its turn sooner. */
const DOWNLOAD_BEFORE_CHROME_TIMEOUT_MS = 10_000;
const PAGE_LIMIT_BYTES = 10 * 1024 * 1024;
const NETWORK_IDLE_TIMEOUT_MS = 5_000;
const BROWSER_CHECK_TIMEOUT_MS = 10_000;
/** How long Chrome may take to answer. A page with a script that never ends does not. */
const CHROME_ANSWER_TIMEOUT_MS = 15_000;
const CHROME_TIMEOUT_MS = 35_000;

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

const BROWSER_CHECK_TITLE =
  /<title[^<>]*>\s*(?:just a moment|one moment|checking (?:your|the) browser|attention required|verify(?:ing)? (?:that )?you are|are you a (?:human|robot)|(?:robot|security|human) (?:check|verification)|pardon our interruption|access (?:to this page has been )?denied)/i;

export function containsBrowserChallenge(html: string): boolean {
  return html.includes('cf_chl') || html.includes('cf-mitigated') || BROWSER_CHECK_TITLE.test(html);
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
    const people = counts.find(({ item }) => /\b(?:servings?|serves|people|persons?|dozen)\b/i.test(findYieldText(item) ?? ''));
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

function normalizeRecipe(recipe: Record<string, unknown>): Recipe {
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
    source: 'browser',
  };
}

function countRows(recipe: Recipe): number {
  return (recipe.recipeIngredient?.length ?? 0) + (recipe.recipeInstructions?.length ?? 0);
}

function isComplete(recipe: Recipe): boolean {
  return Boolean(recipe.recipeIngredient?.length && recipe.recipeInstructions?.length);
}

interface PageNode {
  type: string;
  name?: string;
  data?: string;
  children?: PageNode[];
}

/**
 * Visit a node and everything in it, in page order. `enter` may return a function
 * to call on the way out, or false to skip what is inside.
 */
function walkPage(root: PageNode, enter: (node: PageNode) => (() => void) | false | void): void {
  // Not recursive, because a page can nest elements deeper than the call stack.
  const pending: Array<PageNode | (() => void)> = [root];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (typeof next === 'function') {
      next();
      continue;
    }
    const leave = enter(next);
    if (leave === false) continue;
    if (leave) pending.push(leave);
    const children = next.children ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) pending.push(children[i]!);
  }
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

  const normalized = normalizeRecipe(recipe);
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

async function configurePage(page: Page) {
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

/* ------------------------------------------------------------------ */
/*  Failures                                                           */
/* ------------------------------------------------------------------ */

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

const timeoutError = () => new ScrapeError('The page took too long to load. Try again later.', 'timeout', { tryLater: true });

function connectionError(error: unknown, url: string): ScrapeError {
  const host = getUrlHost(url);
  return errorCode(error) === 'ENOTFOUND'
    ? new ScrapeError(`Could not find ${host}. Check the link and your internet connection.`, 'unreachable')
    : new ScrapeError(
      `Could not connect to ${host} (${errorCode(error) ?? errorText(error)}). Try again later.`,
      'unreachable',
      { tryLater: true },
    );
}

function statusError(status: number): ScrapeError | undefined {
  if (status < 400) return undefined;
  if (status === 404 || status === 410) {
    return new ScrapeError(`This page does not exist (HTTP ${status}). Check the link.`, 'missing');
  }
  if (status >= 500) {
    return new ScrapeError(`The site has a problem right now (HTTP ${status}). Try again later.`, 'unavailable', { tryLater: true });
  }
  return new ScrapeError(`The site refused to show this page to this computer (HTTP ${status}).`, 'refused', { tryLater: status === 429 });
}

function noRecipeError(html: string): ScrapeError {
  return containsBrowserChallenge(html)
    ? new ScrapeError('The site checks for robots and did not show this page to this computer.', 'refused')
    : new ScrapeError('No recipe data was found on this page.', 'no-recipe');
}

/** Refuse an address on a private network, and say when a name does not exist. */
async function checkAddress(url: string, signal?: AbortSignal): Promise<void> {
  try {
    await assertSafePublicUrl(url, signal);
  } catch (error) {
    throwIfAborted(signal);
    throw errorCode(error) ? connectionError(error, url) : new ScrapeError(errorText(error), 'blocked');
  }
}

/* ------------------------------------------------------------------ */
/*  Reading a page                                                     */
/* ------------------------------------------------------------------ */

async function readBody(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > PAGE_LIMIT_BYTES) throw new ScrapeError('This page is too large to read.', 'unreadable');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Older sites do not use UTF-8, and say so in a header or at the top of the page. */
function decodePage(body: Buffer, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)
    ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(body.toString('latin1', 0, 2_048));
  try {
    return new TextDecoder(charset?.[1]).decode(body);
  } catch {
    return body.toString('utf8');
  }
}

/** Download a page without a browser and read the recipe in it. */
async function readDownload(url: string, timeoutMs: number, signal?: AbortSignal): Promise<Recipe> {
  const { signal: timedSignal, cleanup } = createTimedSignal(signal, timeoutMs);
  let response: Response | undefined;

  try {
    const result = await safePublicFetchWithRedirects(url, {
      headers: {
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'user-agent': DOWNLOAD_USER_AGENT,
      },
      signal: timedSignal,
    });
    response = result.response;

    const refusal = statusError(response.status);
    if (refusal) throw refusal;

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType && !/text|html|xml|json/i.test(contentType)) {
      const kind = sanitizeTerminalText(contentType.split(';')[0]!.trim());
      throw new ScrapeError(`This link opens a file (${kind}), not a web page.`, 'unreadable');
    }

    const html = decodePage(await readBody(response), contentType);
    const recipe = extractRecipeFromHtml(html, result.finalUrl);
    if (recipe && countRows(recipe) > 0) return recipe;
    throw noRecipeError(html);
  } catch (error) {
    throwIfAborted(signal);
    if (timedSignal.aborted) throw timeoutError();
    if (error instanceof ScrapeError) throw error;
    if (error instanceof UnsafeRedirectError) throw new ScrapeError(error.message, 'blocked');
    throw connectionError(error, url);
  } finally {
    cleanup();
    void response?.body?.cancel().catch(() => undefined);
  }
}

async function launchChrome(options: LaunchOptions) {
  try {
    // With a pipe, Chrome also exits when this program is killed.
    return await puppeteer.launch({ ...options, pipe: true });
  } catch (error) {
    throwIfAborted(options.signal);
    // Without a pipe, the error holds what Chrome said, such as that it has no sandbox.
    return puppeteer.launch(options);
  }
}

function describeStartFailure(error: unknown): string {
  return isBrowserSandboxError(error)
    ? 'Chrome could not start, because its sandbox does not work here. '
      + 'In a container you trust, set PARSELY_DISABLE_BROWSER_SANDBOX=1.'
    : 'Chrome could not start.';
}

/** Open a page in Chrome, wait for it to settle, and read the recipe in it. */
async function readWithChrome(
  chromePath: string,
  url: string,
  onStatus: (status: ScrapeStatus) => void,
  signal?: AbortSignal,
): Promise<Recipe> {
  const { signal: timedSignal, cleanup } = createTimedSignal(signal, CHROME_TIMEOUT_MS);
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  let proxy: BrowserProxy | undefined;
  let refusedAddress: ScrapeError | undefined;
  let status = 0;

  try {
    proxy = await startBrowserProxy(timedSignal);
    browser = await launchChrome({
      headless: true,
      executablePath: chromePath,
      protocolTimeout: CHROME_ANSWER_TIMEOUT_MS,
      signal: timedSignal,
      // Otherwise these signals would stop Chrome but not this program.
      handleSIGTERM: false,
      handleSIGHUP: false,
      args: [
        ...buildBrowserArgs(),
        ...proxy.args,
        // Chrome does not open a site that has no HTTPS otherwise.
        ...(url.startsWith('http:') ? ['--disable-features=HttpsFirstBalancedMode,HttpsFirstBalancedModeAutoEnable'] : []),
      ],
    });

    const page = await browser.newPage();
    await configurePage(page);
    // An open dialog stops the page.
    page.on('dialog', (dialog) => { dialog.dismiss().catch(() => undefined); });
    page.on('response', (response) => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) status = response.status();
    });

    // The proxy keeps every connection off the local network. This check covers
    // this page only, and lets us say why a redirect was refused.
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      checkAddress(request.url(), timedSignal).then(
        () => request.continue(),
        (error: unknown) => {
          if (error instanceof ScrapeError && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
            refusedAddress ??= error;
          }
          return request.abort('blockedbyclient');
        },
      ).catch(() => undefined);
    });

    let slow = false;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS }).catch((error: unknown) => {
      if (!(error instanceof TimeoutError)) throw error;
      slow = true;
    });

    let html = '';
    let recipe: Recipe | null = null;
    const read = async () => {
      try {
        html = await page.content();
      } catch (error) {
        // The page is on its way to another one, as after a browser check.
        if (!browser?.connected || !/context|navigat/i.test(errorText(error))) throw error;
      }
      recipe = extractRecipeFromHtml(html, page.url());
      return recipe !== null && isComplete(recipe);
    };

    let complete = await read();
    let checking = containsBrowserChallenge(html);
    if (!complete && checking) onStatus({ phase: 'browser', message: 'The site is checking the browser. Waiting\u2026' });
    const checkEnds = Date.now() + BROWSER_CHECK_TIMEOUT_MS;
    while (!complete) {
      await page.waitForNetworkIdle({ idleTime: 500, timeout: NETWORK_IDLE_TIMEOUT_MS }).catch(() => undefined);
      complete = await read();
      // The page behind a check needs time to settle as well.
      if (!checking || Date.now() > checkEnds) break;
      checking = containsBrowserChallenge(html);
    }

    if (refusedAddress) throw refusedAddress;
    if (recipe && countRows(recipe) > 0) return recipe;
    throw slow ? timeoutError() : statusError(status) ?? noRecipeError(html);
  } catch (error) {
    throwIfAborted(signal);
    if (refusedAddress) throw refusedAddress;
    if (error instanceof ScrapeError) throw error;
    if (!browser) throw new ChromeError(timedSignal.aborted ? 'Chrome took too long to start.' : describeStartFailure(error));
    if (timedSignal.aborted || /timed out/i.test(errorText(error))) throw timeoutError();
    const netError = /net::\w+/.exec(errorText(error))?.[0];
    throw new ChromeError(`Chrome could not open the page${netError ? ` (${netError})` : ''}.`);
  } finally {
    cleanup();
    await browser?.close().catch(() => undefined);
    await proxy?.close();
  }
}

/* ------------------------------------------------------------------ */
/*  Public orchestrator                                                */
/* ------------------------------------------------------------------ */

async function readRecipe(
  url: string,
  onStatus: (status: ScrapeStatus) => void,
  signal: AbortSignal | undefined,
  locateChrome: () => Promise<string | null>,
): Promise<Recipe> {
  const address = normalizeRecipeUrl(url);
  if (!address) throw new ScrapeError('Invalid URL. Please enter a valid http or https recipe URL.', 'invalid-link');
  await checkAddress(address, signal);

  const chromePath = await locateChrome();
  let partial: Recipe | undefined;
  let failure: ScrapeError | undefined;

  onStatus({ phase: 'browser', message: 'Downloading the page\u2026' });
  try {
    const recipe = await readDownload(address, chromePath ? DOWNLOAD_BEFORE_CHROME_TIMEOUT_MS : PAGE_TIMEOUT_MS, signal);
    if (isComplete(recipe)) return recipe;
    partial = recipe;
  } catch (error) {
    if (!(error instanceof ScrapeError) || ['blocked', 'missing', 'unreadable'].includes(error.reason)) throw error;
    failure = error;
  }

  if (!chromePath) {
    if (partial) return partial;
    if (failure?.reason !== 'no-recipe' && failure?.reason !== 'refused') throw failure;
    throw new ScrapeError(
      `${failure.message} Chrome or Chromium was not found on this computer, and some pages can only be read with it.`,
      failure.reason,
      { tryLater: failure.tryLater, chromeMissing: true },
    );
  }

  onStatus({ phase: 'browser', message: 'Opening the page in Chrome\u2026' });
  try {
    const recipe = await readWithChrome(chromePath, address, onStatus, signal);
    return partial && !isComplete(recipe) && countRows(partial) >= countRows(recipe) ? partial : recipe;
  } catch (error) {
    throwIfAborted(signal);
    if (partial) return partial;
    if (!(error instanceof ChromeError) || !failure) throw error;
    // Chrome never saw the page, so what the download found is the best answer.
    throw failure.reason === 'unreachable'
      ? failure
      : new ScrapeError(`${failure.message} ${error.message}`, failure.reason, { tryLater: failure.tryLater });
  }
}

/**
 * Read the recipe on a page with this computer: from a plain download when it
 * holds a complete recipe, or else with Chrome. A recipe may come back with only
 * ingredients or only steps. Throws a `ScrapeError`, or an `AbortError`.
 */
export async function scrapeRecipe(
  url: string,
  onStatus: (status: ScrapeStatus) => void,
  signal?: AbortSignal,
  locateChrome: () => Promise<string | null> = findChrome,
): Promise<Recipe> {
  try {
    const recipe = await readRecipe(url, onStatus, signal, locateChrome);
    onStatus({ phase: 'done', message: isComplete(recipe) ? 'Recipe found!' : 'Found only part of a recipe.', recipe });
    return recipe;
  } catch (error) {
    throwIfAborted(signal);
    onStatus({ phase: 'error', message: errorText(error) });
    throw error;
  }
}
