import type { Readable } from 'node:stream';
import { connect } from './account.js';
import type { CredentialStoreOptions } from './credentials.js';
import type { CloudParseResult, MultimodalParsePayload, ParselyClient } from './parsely-client.js';
import { fromEphemeralRecipe, ingredientRows, instructionRows } from './recipe-format.js';
import { recipePage } from './recipe-page.js';
import {
  extractRecipeFromHtml,
  scrapeRecipe,
  type Recipe,
  type ScrapeStatus,
} from './scraper.js';
import { CliError, exitCodeForError, EXIT_CODES, inWords, ParselyApiError } from '../utils/errors.js';
import {
  classifyRecipeInput,
  MAX_LOCAL_TEXT_BYTES,
  readLocalInputPayload,
  type ClassifiedRecipeInput,
} from '../utils/input.js';

interface AccountOptions {
  folder?: string;
  apiUrl?: string;
  credentialOptions?: CredentialStoreOptions;
  fetchImpl?: typeof fetch;
}

export interface ParsePipelineOptions extends AccountOptions {
  /** 'auto' saves when signed in, and only warns when that fails. `true` fails instead. */
  save?: boolean | 'auto';
  onStatus?: (status: ScrapeStatus) => void;
  /** Called once this computer has read the whole recipe, before it is saved. */
  onRecipe?: (recipe: Recipe) => void;
  /** Stops the reading. A save that has started goes on. */
  signal?: AbortSignal;
  cwd?: string;
  stdin?: Readable;
  stdinIsTTY?: boolean;
  scrapeLocalUrl?: typeof scrapeRecipe;
}

export interface ParsePipelineResult {
  recipe: Recipe;
  classified: ClassifiedRecipeInput;
  saved: boolean;
  recipeId?: string;
  folderId?: string | null;
  isPrivate: boolean;
  warning?: string;
}

/** What this computer found, and what is wrong with it. */
interface LocalReading {
  recipe?: Recipe;
  problem?: string;
}

const NOT_SAVED = 'Parsely did not save this recipe.';

function checkRecipe(recipe: Recipe | null | undefined): LocalReading {
  const ingredients = recipe ? ingredientRows(recipe).some(({ text }) => text.trim()) : false;
  const steps = recipe ? instructionRows(recipe).some(({ text }) => text.trim()) : false;
  if (!recipe || (!ingredients && !steps)) return { problem: 'This page has no recipe.' };
  if (ingredients && steps) return { recipe };
  return { recipe, problem: `The recipe on this page has no ${ingredients ? 'steps' : 'ingredients'}.` };
}

async function readLink(url: string, options: ParsePipelineOptions): Promise<LocalReading> {
  try {
    const recipe = await (options.scrapeLocalUrl ?? scrapeRecipe)(url, (status) => {
      // Parsely can still go on where this computer stops.
      if (status.phase !== 'done' && status.phase !== 'error') options.onStatus?.(status);
    }, options.signal);
    return checkRecipe(recipe && { ...recipe, originalUrl: url });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const message = error instanceof Error ? error.message.trim() : '';
    return { problem: message ? message.replace(/[^.!?]$/, '$&.') : 'This computer could not read the page.' };
  }
}

function readFileHere({ kind, content }: MultimodalParsePayload): LocalReading {
  if (kind !== 'html' && kind !== 'json') return {};
  const html = kind === 'html'
    ? content
    : `<script type="application/ld+json">${content.replaceAll('<', '\\u003c')}</script>`;
  return checkRecipe(extractRecipeFromHtml(html));
}

function notSavedWarning(error: unknown): string {
  const message = error instanceof Error ? error.message : NOT_SAVED;
  const answerLost = error instanceof ParselyApiError && (error.code === 'timeout' || error.code === 'unreadable');
  return answerLost
    ? `This may not be saved. ${message} Saving it again does not make a second copy.`
    : `Not saved. ${message}`;
}

/** Sends the recipe itself, so Parsely saves what the person sees. */
async function upload(
  client: ParselyClient,
  recipe: Recipe,
  url: string | undefined,
  options: { folderId?: string; onWait?: (seconds: number) => void },
): Promise<CloudParseResult> {
  const html = recipePage(recipe);
  const saveOptions = { ...options, save: true };
  return requireSaved(url === undefined
    // As 'html' and not 'json', because only recipe data on a page is kept word for word.
    ? await client.parseMultimodal({ kind: 'html', mimeType: 'text/html', content: html }, saveOptions)
    : await client.parseUrl(url, { ...saveOptions, html }));
}

function isOnlyAboutSaving(error: unknown): boolean {
  return error instanceof ParselyApiError && (error.code === 'read_only' || error.code === 'not_saved');
}

/** Without an error, Parsely only leaves a recipe unsaved when too many were saved. */
function requireSaved(result: CloudParseResult): CloudParseResult {
  if (!result.saved) throw new ParselyApiError(result.warning ?? NOT_SAVED, 429, 'rate_limited');
  return result;
}

/** Lets Parsely do the reading. */
async function readByParsely(
  read: (save: boolean) => Promise<CloudParseResult>,
  save: boolean | 'auto',
): Promise<CloudParseResult> {
  try {
    const result = await read(save !== false);
    return save && !result.saved ? { ...result, warning: result.warning ?? NOT_SAVED } : result;
  } catch (error) {
    if (save !== 'auto' || !isOnlyAboutSaving(error)) throw error;
    return { ...await read(false), warning: notSavedWarning(error) };
  }
}

/** Neither side could read all of it. The reason that helps most comes first. */
function combineErrors(problem: string, error: ParselyApiError): ParselyApiError {
  const exitCode = exitCodeForError(error);
  let message = error.message;
  if (error.status === 422) message = `${error.message} This computer: ${problem}`;
  else if (exitCode === EXIT_CODES.temporary || exitCode === EXIT_CODES.auth) {
    message = `${problem} Parsely could not read it either: ${error.message}`;
  }
  return new ParselyApiError(message, error.status, error.code, error.retryAfterSeconds);
}

async function readAndSave(
  classified: ClassifiedRecipeInput,
  options: ParsePipelineOptions,
): Promise<ParsePipelineResult> {
  const { onStatus, signal } = options;
  let save = options.save ?? false;
  const client = connect(options);
  if (save === true && !client) {
    throw new CliError(
      'Saving to your Parsely cookbook requires authentication. Run `parsely login` or set PARSELY_API_KEY.',
      EXIT_CODES.auth,
    );
  }

  // First the folder, so a wrong name fails before anything is saved.
  let folderId: string | undefined;
  let warning: string | undefined;
  if (client && save && options.folder) {
    onStatus?.({ phase: 'cloud', message: `Resolving folder "${options.folder}"…` });
    try {
      folderId = await client.resolveFolderId(options.folder, signal);
    } catch (error) {
      const exitCode = exitCodeForError(error);
      const canGoOn = exitCode === EXIT_CODES.temporary || exitCode === EXIT_CODES.auth;
      if (save === true || signal?.aborted || !canGoOn) throw error;
      save = false;
      warning = notSavedWarning(error);
    }
  }

  const url = classified.type === 'url' ? classified.url : undefined;
  const payload = classified.type === 'url' ? undefined : await readLocalInputPayload(classified, options.stdin);
  const { recipe, problem } = payload ? readFileHere(payload) : await readLink(url!, options);
  signal?.throwIfAborted();

  const onWait = (seconds: number) => {
    onStatus?.({ phase: 'cloud', message: `Parsely is busy. Trying again in ${inWords(seconds)}…` });
  };
  const readHere = (localRecipe: Recipe, note: string | undefined): ParsePipelineResult => ({
    recipe: localRecipe, classified, saved: false, isPrivate: Boolean(payload), warning: note,
  });
  const fromParsely = (result: CloudParseResult): ParsePipelineResult => ({
    recipe: fromEphemeralRecipe(result.recipe, result),
    classified,
    saved: result.saved,
    recipeId: result.recipeId,
    folderId: result.folderId,
    isPrivate: result.isPrivate,
    warning: warning ?? result.warning,
  });

  if (recipe && !problem) {
    options.onRecipe?.(recipe);
    if (!client || !save) return readHere(recipe, warning);
    onStatus?.({ phase: 'cloud', message: 'Saving to your Parsely cookbook…' });
    try {
      return fromParsely(await upload(client, recipe, url, { folderId, onWait }));
    } catch (error) {
      if (save === true) throw error;
      return readHere(recipe, notSavedWarning(error));
    }
  }

  if (!client) {
    const signedOut = `${problem} Sign in with \`parsely login\`, and Parsely can read more pages.`;
    if (recipe) return readHere(recipe, signedOut);
    if (url) throw new CliError(signedOut, EXIT_CODES.error);
    throw new CliError(
      'Local file, image, PDF, and stdin parsing requires a Parsely account. Run `parsely login` or set PARSELY_API_KEY.',
      EXIT_CODES.auth,
    );
  }

  if (problem && payload && Buffer.byteLength(payload.content) > MAX_LOCAL_TEXT_BYTES) {
    const tooLarge = `This file has no complete recipe data, and Parsely cannot read files over ${MAX_LOCAL_TEXT_BYTES / 1024} KB.`;
    if (recipe && save !== true) return readHere(recipe, tooLarge);
    throw new Error(tooLarge);
  }

  onStatus?.({
    phase: 'cloud',
    message: payload ? `Parsely is reading ${payload.filename ?? payload.kind}…` : 'Parsely is reading the page…',
  });
  let result: CloudParseResult;
  try {
    result = await readByParsely((saveIt) => {
      const parseOptions = { save: saveIt, folderId: saveIt ? folderId : undefined, signal, onWait };
      return payload ? client.parseMultimodal(payload, parseOptions) : client.parseUrl(url!, parseOptions);
    }, save);
  } catch (error) {
    if (signal?.aborted || !problem || !(error instanceof ParselyApiError) || isOnlyAboutSaving(error)) throw error;
    if (recipe && save !== true && exitCodeForError(error) === EXIT_CODES.temporary) {
      return readHere(recipe, `${problem} Parsely could not read the rest: ${error.message}`);
    }
    throw combineErrors(problem, error);
  }
  return fromParsely(save === true ? requireSaved(result) : result);
}

/** Reads a link, a file, or stdin: on this computer first, and with Parsely when that is not enough. */
export async function resolveAndParseRecipe(
  rawInput: string | undefined,
  options: ParsePipelineOptions = {},
): Promise<ParsePipelineResult> {
  const classified = classifyRecipeInput(rawInput, { cwd: options.cwd, stdinIsTTY: options.stdinIsTTY });
  const result = await readAndSave(classified, options);
  options.onStatus?.({ phase: 'done', message: 'Recipe ready!', recipe: result.recipe });
  return result;
}

/** Saves the recipe on screen as it is. */
export async function saveDisplayedRecipe(
  context: { recipe: Recipe; classified?: ClassifiedRecipeInput; sourceUrl?: string },
  options: AccountOptions & { signal?: AbortSignal } = {},
): Promise<{ recipeId?: string; isPrivate: boolean }> {
  const client = connect(options);
  if (!client) {
    throw new CliError(
      'Not logged in. Run `parsely login` or set PARSELY_API_KEY to save recipes.',
      EXIT_CODES.auth,
    );
  }
  const { recipe, classified, sourceUrl } = context;
  const folderId = options.folder ? await client.resolveFolderId(options.folder, options.signal) : undefined;
  const link = classified ? (classified.type === 'url' ? classified.url : undefined) : sourceUrl;
  const url = link && /^https?:\/\//i.test(link) ? link : undefined;
  const { recipeId, isPrivate } = await upload(client, recipe, url, { folderId });
  return { recipeId, isPrivate };
}
