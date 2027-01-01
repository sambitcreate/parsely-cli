import type { Browser, LaunchOptions, Page, PuppeteerNode } from 'puppeteer-core';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  assertSafePublicUrl,
  getUrlHost,
  normalizeRecipeUrl,
} from '../utils/helpers.js';
import { readRecipeInPage } from './page-reader.js';
import { containsBrowserChallenge } from './page-recipe.js';
import { startBrowserProxy, type BrowserProxy } from '../utils/browser-proxy.js';
import { CliError, EXIT_CODES } from '../utils/errors.js';
import { safePublicFetchWithRedirects, UnknownStatusError, UnsafeRedirectError } from '../utils/ssrf.js';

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
  /** What the other amounts are for. */
  servingSize?: string | null;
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

export type RecipeInstruction = string | { text: string; section?: string };

export interface Recipe {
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
  video?: RecipeVideoMetadata | null;
  saved?: boolean;
  isPrivate?: boolean;
  folderId?: string | null;
  notes?: string | null;
  personalNotes?: string | null;
  /** True when Parsely shortened the recipe to fit its response limits. */
  truncated?: boolean;
  source: 'browser' | 'cloud' | 'cookbook';
}

/**
 * Why a page gave no recipe. `unreadable` is a file or a page that is too large,
 * and `blocked` is an address on a private network.
 */
export type ScrapeFailure =
  | 'invalid-link' | 'blocked' | 'unreachable' | 'missing' | 'refused' | 'unavailable' | 'timeout' | 'unreadable' | 'no-recipe';

export class ScrapeError extends CliError {
  readonly tryLater: boolean;
  /** True when Chrome might have read the page, but is not installed. */
  readonly chromeMissing: boolean;

  constructor(
    message: string,
    readonly reason: ScrapeFailure,
    { tryLater = false, chromeMissing = false }: { tryLater?: boolean; chromeMissing?: boolean } = {},
  ) {
    super(message, tryLater ? EXIT_CODES.temporary : EXIT_CODES.error);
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
  if (status >= 500 && status < 600) {
    return new ScrapeError(`The site has a problem right now (HTTP ${status}). Try again later.`, 'unavailable', { tryLater: true });
  }
  return new ScrapeError(`The site refused to show this page to this computer (HTTP ${status}).`, 'refused', { tryLater: status === 429 });
}

function noRecipeError(html: string): ScrapeError {
  if (containsBrowserChallenge(html)) {
    return new ScrapeError('The site checks for robots and did not show this page to this computer.', 'refused');
  }
  const members = /<input[^>]+type=["']?password/i.test(html)
    ? ' It has a form to sign in, so the site may show the recipe only to members.'
    : '';
  return new ScrapeError(`No recipe data was found on this page.${members}`, 'no-recipe');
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

function countRows(recipe: Recipe): number {
  return (recipe.recipeIngredient?.length ?? 0) + (recipe.recipeInstructions?.length ?? 0);
}

function isComplete(recipe: Recipe): boolean {
  return Boolean(recipe.recipeIngredient?.length && recipe.recipeInstructions?.length);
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

/** Reads a page, and names it by its own address: many links are short ones that lead elsewhere. */
async function readPage(html: string, pageUrl: string, signal: AbortSignal): Promise<Recipe | null> {
  try {
    const recipe = await readRecipeInPage(html, pageUrl, signal);
    return recipe && { ...recipe, originalUrl: normalizeRecipeUrl(pageUrl) ?? undefined };
  } catch (error) {
    if (signal.aborted) throw error;
    throw new ScrapeError('This page could not be read.', 'unreadable');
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
      const kind = /^[\w.+-]{1,40}\/[\w.+-]{1,40}(?=\s*(?:;|$))/.exec(contentType)?.[0];
      throw new ScrapeError(`This link opens a file${kind ? ` (${kind})` : ''}, not a web page.`, 'unreadable');
    }

    const html = decodePage(await readBody(response), contentType);
    const recipe = await readPage(html, result.finalUrl, timedSignal);
    if (recipe && countRows(recipe) > 0) return recipe;
    throw noRecipeError(html);
  } catch (error) {
    throwIfAborted(signal);
    if (timedSignal.aborted) throw timeoutError();
    if (error instanceof ScrapeError) throw error;
    if (error instanceof UnsafeRedirectError) throw new ScrapeError(error.message, 'blocked');
    throw error instanceof UnknownStatusError ? statusError(error.status)! : connectionError(error, url);
  } finally {
    cleanup();
    void response?.body?.cancel().catch(() => undefined);
  }
}

async function launchChrome(puppeteer: PuppeteerNode, options: LaunchOptions): Promise<Browser> {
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
  onStatus: (message: string) => void,
  signal?: AbortSignal,
): Promise<Recipe> {
  const { signal: timedSignal, cleanup } = createTimedSignal(signal, CHROME_TIMEOUT_MS);
  const { default: puppeteer, TimeoutError } = await import('puppeteer-core');
  let browser: Browser | undefined;
  let proxy: BrowserProxy | undefined;
  let refusedAddress: ScrapeError | undefined;
  let status = 0;
  // Not page.url(), which the page can change without going anywhere.
  let address = url;

  try {
    proxy = await startBrowserProxy(timedSignal);
    browser = await launchChrome(puppeteer, {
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
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        status = response.status();
        address = response.url();
      }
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
      recipe = await readPage(html, address, timedSignal);
      return recipe !== null && isComplete(recipe);
    };

    let complete = await read();
    let checking = containsBrowserChallenge(html);
    if (!complete && checking) onStatus('The site is checking the browser. Waiting\u2026');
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

/**
 * Read the recipe on a page with this computer: from a plain download when it
 * holds a complete recipe, or else with Chrome. A recipe may come back with only
 * ingredients or only steps. Throws a `ScrapeError`, or an `AbortError`.
 */
export async function scrapeRecipe(
  url: string,
  onStatus: (message: string) => void,
  signal?: AbortSignal,
  locateChrome: () => Promise<string | null> = findChrome,
): Promise<Recipe> {
  const address = normalizeRecipeUrl(url);
  if (!address) throw new ScrapeError('Invalid URL. Please enter a valid http or https recipe URL.', 'invalid-link');
  await checkAddress(address, signal);

  const chromePath = await locateChrome();
  let partial: Recipe | undefined;
  let failure: ScrapeError | undefined;

  onStatus('Downloading the page\u2026');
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
    throw new ScrapeError(failure.message, failure.reason, { tryLater: failure.tryLater, chromeMissing: true });
  }

  onStatus('Opening the page in Chrome\u2026');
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
