import puppeteer from 'puppeteer-core';
import * as cheerio from 'cheerio';
import OpenAI from 'openai';
import { z } from 'zod';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { isoToMinutes, loadConfig, normalizeRecipeUrl, sanitizeTerminalText } from '../utils/helpers.js';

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

export interface Recipe {
  name?: string;
  description?: string;
  prepTime: number;
  cookTime: number;
  totalTime: number;
  servings: number;
  recipeIngredient?: string[];
  ingredientSections?: Array<string | undefined>;
  recipeInstructions?: Array<
    string | { name?: string; text?: string; itemListElement?: Array<{ text?: string }> }
  >;
  nutrition?: NutritionInfo | null;
  source: 'browser' | 'ai';
}

export type ScrapePhase = 'browser' | 'parsing' | 'ai' | 'done' | 'error';

export interface ScrapeStatus {
  phase: ScrapePhase;
  message: string;
  recipe?: Recipe;
}

const BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-blink-features=AutomationControlled',
];

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

const PAGE_TIMEOUT_MS = 20_000;
const NETWORK_IDLE_TIMEOUT_MS = 5_000;
const AI_TIMEOUT_MS = 30_000;
const AI_SOURCE_LIMIT = 120_000;

/* ------------------------------------------------------------------ */
/*  JSON-LD helpers                                                    */
/* ------------------------------------------------------------------ */

/**
 * Walk through JSON-LD script blocks and return the first Recipe object found.
 * Handles direct Recipe type, @graph arrays, and nested lists.
 */
export function findRecipeJson(scripts: string[]): Record<string, unknown> | null {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);

  const isRecipeType = (value: unknown): boolean => {
    const types = Array.isArray(value) ? value : [value];

    return types.some((type) => {
      if (typeof type !== 'string') {
        return false;
      }

      const normalized = type.trim().toLowerCase();
      return normalized === 'recipe' || normalized.endsWith('/recipe') || normalized.endsWith('#recipe');
    });
  };

  for (const raw of scripts) {
    let data: unknown;
    try {
      data = JSON.parse(cleanJsonLd(raw));
    } catch {
      continue;
    }

    const candidates: unknown[] = [data];
    const seen = new WeakSet<object>();

    // Use an index-based loop because nested JSON-LD nodes are pushed as we go.
    for (let i = 0; i < candidates.length; i++) {
      const obj = candidates[i];
      if (Array.isArray(obj)) {
        candidates.push(...obj);
        continue;
      }

      if (!isRecord(obj) || seen.has(obj)) {
        continue;
      }

      seen.add(obj);

      if (isRecipeType(obj['@type'])) {
        return obj;
      }

      if (obj['@graph']) {
        candidates.push(obj['@graph']);
      }

      candidates.push(...Object.values(obj));
    }
  }

  return null;
}

export function containsBrowserChallenge(html: string): boolean {
  return html.includes('cf_chl') ||
    html.includes('window._cf_chl_opt') ||
    html.includes('cf-mitigated');
}

function normalizeText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const $ = cheerio.load(`<body>${sanitizeTerminalText(trimmed)}</body>`);
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  return text || undefined;
}

function normalizeSectionHeading(value: unknown): string | undefined {
  const text = normalizeText(value);
  if (!text) return undefined;
  const cleaned = text.replace(/:\s*$/u, '').trim();
  return cleaned || undefined;
}

function normalizeInstruction(
  value: unknown,
): string | { name?: string; text?: string; itemListElement?: Array<{ text?: string }> } | undefined {
  if (typeof value === 'string') {
    return normalizeText(value);
  }

  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const record = value as { name?: unknown; text?: unknown; itemListElement?: unknown };
  const name = normalizeSectionHeading(record.name);
  const text = normalizeText(record.text);
  const itemListElement = Array.isArray(record.itemListElement)
    ? record.itemListElement
        .map((item) => {
          if (typeof item === 'string') {
            const normalized = normalizeText(item);
            return normalized ? { text: normalized } : null;
          }
          if (item && typeof item === 'object') {
            const normalized = normalizeText((item as { text?: unknown }).text);
            return normalized ? { text: normalized } : null;
          }
          return null;
        })
        .filter((item): item is { text: string } => item !== null)
    : undefined;

  if (text) {
    return {
      ...(name && itemListElement && itemListElement.length > 0 ? { name } : {}),
      text,
      ...(itemListElement && itemListElement.length > 0 ? { itemListElement } : {}),
    };
  }

  if (itemListElement && itemListElement.length > 0) {
    return {
      ...(name ? { name } : {}),
      itemListElement,
    };
  }

  return undefined;
}

function normalizeInstructions(
  value: unknown,
): Recipe['recipeInstructions'] | undefined {
  if (Array.isArray(value)) {
    const steps = value
      .map((step) => normalizeInstruction(step))
      .filter(
        (
          step,
        ): step is string | { name?: string; text?: string; itemListElement?: Array<{ text?: string }> } =>
          Boolean(step),
      );

    return steps.length > 0 ? steps : undefined;
  }

  const single = normalizeInstruction(value);
  return single ? [single] : undefined;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseTimeField(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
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

function parseServings(value: unknown): number {
  const n = toFiniteNumber(value);
  if (n != null && n > 0) return Math.round(n);
  if (typeof value === 'string') {
    const match = value.match(/(\d+)/);
    if (match) return parseInt(match[1], 10);
  }
  if (Array.isArray(value) && value.length > 0) {
    return parseServings(value[0]);
  }
  return 4;
}

function normalizeNutrition(value: unknown): NutritionInfo | null {
  if (!isRecord(value)) return null;
  const raw = value as Record<string, unknown>;

  const pick = (key: string): string | null => {
    const v = raw[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (isRecord(v)) {
      const nested = v['value'];
      if (typeof nested === 'string' && nested.trim()) return nested.trim();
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

function normalizeRecipePayload(
  recipe: Record<string, unknown>,
  source: Recipe['source'],
): Recipe {
  const ingredientSource = recipe.recipeIngredient ?? recipe.ingredients;
  const recipeIngredient = (Array.isArray(ingredientSource) ? ingredientSource : [ingredientSource])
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
    servings: parseServings(recipe.recipeYield ?? recipe.yield ?? recipe.servings),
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

function extractHtmlIngredientSections(
  $: cheerio.CheerioAPI,
  expectedCount: number,
): Array<string | undefined> | undefined {
  if (expectedCount <= 0) return undefined;

  // 1. WordPress Recipe Maker (WPRM)
  const wprmGroups = $('.wprm-recipe-ingredient-group');
  if (wprmGroups.length > 0) {
    const sections: Array<string | undefined> = [];
    let hasAnySection = false;

    wprmGroups.each((_idx, group) => {
      const heading = normalizeSectionHeading($(group).find('.wprm-recipe-group-name').first().text());
      const items = $(group).find('.wprm-recipe-ingredient, li');
      items.each((_i, item) => {
        if ($(item).text().trim()) {
          if (heading) hasAnySection = true;
          sections.push(heading);
        }
      });
    });

    if (hasAnySection && sections.length === expectedCount) {
      return sections;
    }
  }

  // 2. Tasty Recipes & Mediavine Create (sibling headings + ul lists)
  const containerSelectors = [
    '.tasty-recipes-ingredients-body',
    '.tasty-recipes-ingredients',
    '.mv-create-ingredients',
  ];
  for (const selector of containerSelectors) {
    const container = $(selector).first();
    if (container.length === 0) continue;

    const sections: Array<string | undefined> = [];
    let currentSection: string | undefined;
    let hasAnySection = false;

    container.children().each((_idx, child) => {
      const tag = (child.type === 'tag' ? child.tagName : '').toLowerCase();
      if (tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5') {
        currentSection = normalizeSectionHeading($(child).text());
        return;
      }
      if (tag === 'p') {
        const strong = $(child).children('strong, b').first();
        if (strong.length > 0 && strong.text().trim() === $(child).text().trim()) {
          currentSection = normalizeSectionHeading(strong.text());
        }
        return;
      }
      if (tag === 'ul' || tag === 'ol') {
        $(child).children('li').each((_i, li) => {
          if ($(li).text().trim()) {
            if (currentSection) hasAnySection = true;
            sections.push(currentSection);
          }
        });
      }
    });

    if (hasAnySection && sections.length === expectedCount) {
      return sections;
    }
  }

  return undefined;
}

export function extractRecipeFromHtml(html: string): Recipe | null {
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

  const recipe = findRecipeJson(scripts);
  if (!recipe) return null;

  const normalized = normalizeBrowserRecipe(recipe);
  if (normalized.recipeIngredient && normalized.recipeIngredient.length > 0) {
    const ingredientSections = extractHtmlIngredientSections($, normalized.recipeIngredient.length);
    if (ingredientSections) {
      normalized.ingredientSections = ingredientSections;
    }
  }
  return normalized;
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

function cleanJsonLd(raw: string): string {
  return raw
    .trim()
    .replace(/^<!--/u, '')
    .replace(/-->$/u, '')
    .trim();
}

function schemaTypeNames(value: unknown): string[] {
  if (typeof value === 'string') {
    const normalized = value.trim().split('/').pop()?.toLowerCase();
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

async function findChrome(): Promise<string | null> {
  const candidates = [
    process.env['PUPPETEER_EXECUTABLE_PATH'],
    process.env['CHROME_PATH'],
    ...CHROME_PATHS,
  ].filter((path): path is string => Boolean(path));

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

function limitAiSource(value: string): string {
  return value.trim().slice(0, AI_SOURCE_LIMIT);
}

async function fetchAiSource(url: string, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal);

  const { signal: timedSignal, cleanup } = createTimedSignal(signal, PAGE_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: {
        'accept-language': 'en-US,en;q=0.9',
        'user-agent': BROWSER_USER_AGENT,
      },
      signal: timedSignal,
    });

    if (!response.ok) {
      throw new Error(`Failed to load recipe page for AI fallback (${response.status})`);
    }

    return limitAiSource(await response.text());
  } catch (error) {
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
  let settledHtml: string | undefined;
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
    browser = await puppeteer.launch({
      headless: true,
      executablePath: chromePath,
      args: BROWSER_ARGS,
    });

    throwIfAborted(signal);
    const page = await browser.newPage();
    await configurePage(page);

    onStatus?.({ phase: 'browser', message: 'Loading recipe page…' });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS });
    await page.waitForNetworkIdle({ idleTime: 500, timeout: NETWORK_IDLE_TIMEOUT_MS }).catch(() => undefined);

    throwIfAborted(signal);
    const html = await page.content();

    if (containsBrowserChallenge(html)) {
      onStatus?.({ phase: 'browser', message: 'Browser challenge detected, retrying page parsing…' });
      await page.waitForFunction(
        () => !document.documentElement.outerHTML.includes('cf_chl'),
        { timeout: 5_000 },
      ).catch(() => undefined);
    }

    throwIfAborted(signal);
    settledHtml = await page.content();

    onStatus?.({ phase: 'parsing', message: 'Scanning recipe schema and JSON-LD blocks…' });
    return {
      recipe: extractRecipeFromHtml(settledHtml),
      html: settledHtml,
    };
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw createAbortError();
    }

    onStatus?.({ phase: 'browser', message: 'Browser extraction failed. Preparing AI fallback…' });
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
  }
}

const AI_SYSTEM_PROMPT =
  'You are a precise recipe extractor. Return strictly minified JSON with keys: ' +
  'name, description, prepTime, cookTime, totalTime, servings, recipeIngredient, recipeInstructions, nutrition. ' +
  'Units: time values in minutes as numbers (e.g. 30, not "PT30M"); servings as a single number. ' +
  'recipeIngredient: array of plain strings (e.g. ["2 cups flour", "1 tsp salt"]). ' +
  'recipeInstructions: array of plain strings, one per step. ' +
  'nutrition: {calories, fatContent, proteinContent, carbohydrateContent, fiberContent, sugarContent, sodiumContent} ' +
  '(all optional strings, include units e.g. "25g", "500 calories"). Set nutrition to null if not available. ' +
  'If information is missing, use reasonable defaults (0 for times, 4 for servings). ' +
  'Use only the provided page content. Do not invent data.';

/**
 * Shape contract for the JSON returned by the AI recipe extractor.
 *
 * All fields are optional because the model may omit any of them; when it
 * does include a field, we require the correct shape so `normalizeAiRecipe`
 * can trust its input instead of silently swallowing shape drift.
 * Unknown keys are allowed to survive minor prompt/model changes.
 */
export const aiRecipeSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  prepTime: z.number().optional(),
  cookTime: z.number().optional(),
  totalTime: z.number().optional(),
  servings: z.number().optional(),
  recipeIngredient: z.array(z.string()).optional(),
  recipeInstructions: z
    .array(
      z.union([
        z.string(),
        z.object({
          text: z.string().optional(),
          itemListElement: z
            .array(z.object({ text: z.string().optional() }))
            .optional(),
        }),
      ]),
    )
    .optional(),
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

/**
 * Parse + validate the raw AI response content. Throws a clear error if the
 * content is not valid JSON or does not match the expected recipe shape.
 */
export function parseAiRecipeResponse(content: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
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

async function scrapeWithAI(url: string, pageSource: string, signal?: AbortSignal): Promise<Recipe> {
  throwIfAborted(signal);
  const { openaiApiKey } = loadConfig();
  if (!openaiApiKey || openaiApiKey === 'YOUR_API_KEY_HERE') {
    throw new Error(
      'OpenAI API key not found. Create a .env.local file with OPENAI_API_KEY=your_key',
    );
  }

  const client = new OpenAI({ apiKey: openaiApiKey });
  const { signal: timedSignal, cleanup } = createTimedSignal(signal, AI_TIMEOUT_MS);
  let response: Awaited<ReturnType<typeof client.chat.completions.create>>;

  try {
    response = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0.2,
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
      response_format: { type: 'json_object' },
    }, { signal: timedSignal });
  } catch (error) {
    if (timedSignal.aborted) {
      throw formatTimeoutError('AI recipe extraction timed out', signal);
    }

    throw error;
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

  // Phase 1 – browser scraping
  onStatus({ phase: 'browser', message: 'Launching browser\u2026' });
  const browserResult = await scrapeWithBrowser(normalizedUrl, onStatus, signal);

  if (browserResult.recipe && hasUsableBrowserRecipe(browserResult.recipe)) {
    onStatus({ phase: 'done', message: 'Recipe found!', recipe: browserResult.recipe });
    return browserResult.recipe;
  }

  // Phase 2 – AI fallback
  onStatus({ phase: 'ai', message: 'Falling back to AI scraper\u2026' });

  try {
    const pageSource = browserResult.html && browserResult.html.trim()
      ? limitAiSource(browserResult.html)
      : await fetchAiSource(normalizedUrl, signal);
    const aiResult = await scrapeWithAI(normalizedUrl, pageSource, signal);
    onStatus({ phase: 'done', message: 'Recipe extracted via AI!', recipe: aiResult });
    return aiResult;
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw createAbortError();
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
