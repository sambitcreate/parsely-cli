import puppeteer from 'puppeteer-core';
import * as cheerio from 'cheerio';
import OpenAI from 'openai';
import { z } from 'zod';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  assertSafePublicUrl,
  isoToMinutes,
  loadConfig,
  normalizeRecipeUrl,
  sanitizeTerminalText,
} from '../utils/helpers.js';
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

export interface Recipe {
  id?: string;
  recipeId?: string;
  name?: string;
  description?: string;
  prepTime: number;
  cookTime: number;
  totalTime: number;
  servings: number;
  recipeIngredient?: string[];
  recipeInstructions?: Array<string | { text?: string; itemListElement?: Array<{ text?: string }> }>;
  originalUrl?: string;
  imageUrl?: string;
  nutrition?: NutritionInfo | null;
  tags?: string[];
  rating?: number | null;
  reviewCount?: number | null;
  yieldText?: string | null;
  yieldQuantity?: number | null;
  yieldUnit?: string | null;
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

  const $ = cheerio.load(`<body>${trimmed}</body>`);
  const text = sanitizeTerminalText($('body').text()).replace(/\s+/g, ' ').trim();
  return text || undefined;
}

function normalizeInstruction(
  value: unknown,
): string | { text?: string; itemListElement?: Array<{ text?: string }> } | undefined {
  if (typeof value === 'string') {
    return normalizeText(value);
  }

  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const text = normalizeText((value as { text?: unknown }).text);
  const itemListElement = Array.isArray((value as { itemListElement?: unknown }).itemListElement)
    ? (value as { itemListElement: Array<{ text?: unknown }> }).itemListElement
        .map((item) => {
          const normalized = normalizeText(item?.text);
          return normalized ? { text: normalized } : null;
        })
        .filter((item): item is { text: string } => item !== null)
    : undefined;

  if (text) {
    return { text, ...(itemListElement && itemListElement.length > 0 ? { itemListElement } : {}) };
  }

  if (itemListElement && itemListElement.length > 0) {
    return { itemListElement };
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
        ): step is string | { text?: string; itemListElement?: Array<{ text?: string }> } =>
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
  return recipe ? normalizeBrowserRecipe(recipe) : null;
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

const RECIPE_CARD_SELECTORS = [
  '[itemtype*="Recipe" i]',
  '.wprm-recipe-container',
  '.tasty-recipes',
  '.mv-create-card',
  '.easyrecipe',
  '.recipe-card',
  '.recipe-callout',
  '.jetpack-recipe',
  '[class*="recipe-card"]',
  '[id*="recipe-card"]',
  '[id*="wprm-recipe"]',
  '[data-recipe]',
].join(', ');

const AI_JSON_LD_LIMIT = 60_000;
const AI_RECIPE_CARD_LIMIT = 40_000;

export function limitAiSource(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (!/<[a-z]/i.test(trimmed)) {
    return trimmed.slice(0, AI_SOURCE_LIMIT);
  }

  const $ = cheerio.load(trimmed);
  const parts: string[] = [];

  const title = $('title').first().text().replace(/\s+/g, ' ').trim();
  if (title) parts.push(`<title>${title}</title>`);

  const metaDescription = $('meta[name="description"]').attr('content')?.replace(/\s+/g, ' ').trim();
  if (metaDescription) parts.push(`<meta-description>${metaDescription}</meta-description>`);

  // 1. Extract JSON-LD blocks before trimming, prioritizing Recipe blocks.
  const recipeJsonLd: string[] = [];
  const otherJsonLd: string[] = [];
  $('script').each((_index, element) => {
    const type = ($(element).attr('type') ?? '').toLowerCase();
    if (!type.includes('ld+json')) return;
    const text = $(element).text().trim();
    if (!text) return;
    if (/recipe|howto/i.test(text)) {
      recipeJsonLd.push(text);
    } else {
      otherJsonLd.push(text);
    }
  });

  let jsonLdChars = 0;
  for (const block of [...recipeJsonLd, ...otherJsonLd]) {
    if (jsonLdChars + block.length > AI_JSON_LD_LIMIT) {
      const remaining = AI_JSON_LD_LIMIT - jsonLdChars;
      if (remaining > 500 && recipeJsonLd.includes(block)) {
        parts.push(`<json-ld>${block.slice(0, remaining)}</json-ld>`);
        jsonLdChars = AI_JSON_LD_LIMIT;
      }
      continue;
    }
    parts.push(`<json-ld>${block}</json-ld>`);
    jsonLdChars += block.length;
  }

  // 2. Extract recipe-card DOM sections before removing boilerplate.
  const cardTexts: string[] = [];
  let cardChars = 0;
  const seenCards = new Set<string>();
  $(RECIPE_CARD_SELECTORS).each((_index, element) => {
    if (cardChars >= AI_RECIPE_CARD_LIMIT) return;
    const clone = $(element).clone();
    clone.find('script, style, noscript, svg, iframe').remove();
    const cardText = clone.text().replace(/\s+/g, ' ').trim();
    if (!cardText || seenCards.has(cardText)) return;
    seenCards.add(cardText);
    const slice = cardText.slice(0, AI_RECIPE_CARD_LIMIT - cardChars);
    if (slice) {
      cardTexts.push(slice);
      cardChars += slice.length;
    }
  });
  if (cardTexts.length > 0) {
    parts.push(`<recipe-card>${cardTexts.join('\n')}</recipe-card>`);
  }

  // 3. Strip non-content boilerplate and append cleaned body text within the remaining budget.
  $('script, style, noscript, svg, iframe, nav, footer, aside').remove();
  const mainRoot = $('main').first().length
    ? $('main').first()
    : $('article').first().length
      ? $('article').first()
      : $('body');
  const bodyText = mainRoot.text().replace(/\s+/g, ' ').trim();
  const prefix = parts.join('\n\n');
  const remainingBudget = AI_SOURCE_LIMIT - prefix.length - (prefix ? 2 : 0);

  if (bodyText && remainingBudget > 0) {
    const bodyTag = `<body-text>${bodyText.slice(0, Math.max(0, remainingBudget - 23))}</body-text>`;
    parts.push(bodyTag);
  }

  const combined = parts.join('\n\n').trim();
  return (combined || trimmed).slice(0, AI_SOURCE_LIMIT);
}

async function fetchAiSource(url: string, signal?: AbortSignal): Promise<string> {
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

    return limitAiSource(await response.text());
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
      recipe: extractRecipeFromHtml(settledHtml),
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
        servings: { type: 'number' },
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
