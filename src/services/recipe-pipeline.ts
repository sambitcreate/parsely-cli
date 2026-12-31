import type { Readable } from 'node:stream';
import { connect } from './account.js';
import type { CredentialStoreOptions } from './credentials.js';
import type { CloudParseResult, MultimodalParsePayload, ParselyClient } from './parsely-client.js';
import { fromEphemeralRecipe, ingredientRows, instructionRows } from './recipe-format.js';
import { readRecipeInPage } from './page-reader.js';
import { recipePage } from './recipe-page.js';
import { scrapeRecipe, ScrapeError, type Recipe, type ScrapeFailure } from './scraper.js';
import {
  exitCodeForError, EXIT_CODES, inWords, notSignedIn, ParselyApiError, ReadingError, SIGN_IN_ADVICE,
} from '../utils/errors.js';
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
  /** What is being done, in words. */
  onStatus?: (message: string) => void;
  /** Called once this computer has read the whole recipe, before it is saved. */
  onRecipe?: (recipe: Recipe) => void;
  /** Stops the reading. A save that has started goes on. */
  signal?: AbortSignal;
  cwd?: string;
  stdin?: Readable;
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
  /** Why it was not saved although it should have been. The warning says the same in words. */
  saveError?: unknown;
}

/** What this computer found, and what is wrong with it. */
interface LocalReading {
  recipe?: Recipe;
  problem?: string;
  error?: ScrapeError;
}

type ServerReading = CloudParseResult & Pick<ParsePipelineResult, 'saveError'>;

const FILE_TIMEOUT_MS = 20_000;
const NOT_SAVED = 'Parsely did not save this recipe.';
/** Parsely would not get further than this computer. */
const DEAD_LINKS: ScrapeFailure[] = ['missing', 'unreachable', 'unreadable'];

function checkRecipe(recipe: Recipe | null | undefined): LocalReading {
  const ingredients = recipe ? ingredientRows(recipe).some(({ text }) => text.trim()) : false;
  const steps = recipe ? instructionRows(recipe).some(({ text }) => text.trim()) : false;
  if (!recipe || (!ingredients && !steps)) return { problem: 'No recipe data was found.' };
  if (ingredients && steps) return { recipe };
  return { recipe, problem: `The recipe has no ${ingredients ? 'steps' : 'ingredients'}.` };
}

async function readLink(url: string, options: ParsePipelineOptions): Promise<LocalReading> {
  try {
    const recipe = await (options.scrapeLocalUrl ?? scrapeRecipe)(
      url, (message) => options.onStatus?.(message), options.signal,
    );
    return checkRecipe({ ...recipe, originalUrl: recipe.originalUrl ?? url });
  } catch (error) {
    if (!(error instanceof ScrapeError) || error.reason === 'invalid-link' || error.reason === 'blocked') throw error;
    return { problem: error.message, error };
  }
}

async function readFileHere({ kind, content }: MultimodalParsePayload, signal: AbortSignal | undefined): Promise<LocalReading> {
  if (kind !== 'html' && kind !== 'json') return {};
  const html = kind === 'html'
    ? content
    : `<script type="application/ld+json">${content.replaceAll('<', '\\u003c')}</script>`;
  const timeout = AbortSignal.timeout(FILE_TIMEOUT_MS);
  try {
    return checkRecipe(await readRecipeInPage(html, undefined, signal ? AbortSignal.any([signal, timeout]) : timeout));
  } catch {
    signal?.throwIfAborted();
    return { problem: 'This computer could not read the file.' };
  }
}

const NO_SECOND_COPY = 'Saving it again does not make a second copy.';

/** Parsely may have saved it, because its answer did not come through. */
export function mayBeSaved(error: unknown): boolean {
  return [error, (error as Error | undefined)?.cause].some((item) => (
    item instanceof ParselyApiError && ['timeout', 'unreadable', 'no_answer'].includes(item.code ?? '')
  ));
}

export function notSavedWarning(error: unknown): string {
  const message = (error instanceof Error && error.message) || NOT_SAVED;
  return mayBeSaved(error) ? `This may not be saved. ${message} ${NO_SECOND_COPY}` : `Not saved. ${message}`;
}

/** For an error that ends the command, which has no warning to say this in. */
function withSaveHint(error: ParselyApiError): ParselyApiError {
  return mayBeSaved(error)
    ? new ParselyApiError(
      `${error.message} It may be saved all the same. ${NO_SECOND_COPY}`, error.status, error.code, error.retryAfterSeconds,
    )
    : error;
}

/** Sends the recipe itself, so Parsely saves what the person sees. */
async function upload(
  client: ParselyClient,
  recipe: Recipe,
  url: string | undefined,
  options: { folderId?: string; onWait?: (seconds: number) => void },
): Promise<CloudParseResult> {
  const html = recipePage(recipe);
  const saveOptions = { ...options, save: true, failure: 'Parsely could not save this recipe' };
  return requireSaved(url === undefined
    // As 'html' and not 'json', because only recipe data on a page is kept word for word.
    ? await client.parseMultimodal({ kind: 'html', mimeType: 'text/html', content: html }, saveOptions)
    : await client.parseUrl(url, { ...saveOptions, html }));
}

function isOnlyAboutSaving(error: unknown): boolean {
  return error instanceof ParselyApiError && (error.code === 'read_only' || error.code === 'not_saved');
}

/** Without an error, Parsely only leaves a recipe unsaved when too many were saved. */
function leftUnsaved({ warning = NOT_SAVED }: CloudParseResult): ParselyApiError {
  return new ParselyApiError(warning, 429, 'rate_limited');
}

function requireSaved(result: CloudParseResult): CloudParseResult {
  if (!result.saved) throw leftUnsaved(result);
  return result;
}

/** Lets Parsely do the reading. */
async function readByParsely(
  read: (save: boolean) => Promise<CloudParseResult>,
  save: boolean | 'auto',
): Promise<ServerReading> {
  try {
    const result = await read(save !== false);
    if (save !== 'auto' || result.saved) return result;
    const saveError = leftUnsaved(result);
    return { ...result, warning: notSavedWarning(saveError), saveError };
  } catch (error) {
    if (save !== 'auto' || !isOnlyAboutSaving(error)) throw error;
    return { ...await read(false), warning: notSavedWarning(error), saveError: error };
  }
}

/** Neither side could read all of it. The reason that helps most comes first. */
function combineErrors({ problem, error: localError }: LocalReading, error: ParselyApiError): Error {
  const chromeMissing = localError?.chromeMissing;
  // With HTTP 400 Parsely says that it did not get the page.
  if (error.status === 422 || (error.status === 400 && localError)) {
    const message = problem ? `${error.message} This computer: ${problem}` : error.message;
    const wasSeen = !localError || localError.reason === 'no-recipe' || (error.status === 422 && localError.reason === 'refused');
    return new ReadingError(
      message, { noRecipe: wasSeen && !localError?.tryLater, chromeMissing }, localError?.tryLater ? localError : error,
    );
  }
  const exitCode = exitCodeForError(error);
  return problem && (exitCode === EXIT_CODES.temporary || exitCode === EXIT_CODES.auth)
    ? new ReadingError(`${problem} Parsely could not read it either: ${error.message}`, { chromeMissing }, error)
    : error;
}

/** Reads a link, a file, or stdin: on this computer first, and with Parsely when that is not enough. */
export async function resolveAndParseRecipe(
  rawInput: string | undefined,
  options: ParsePipelineOptions = {},
): Promise<ParsePipelineResult> {
  let classified = classifyRecipeInput(rawInput, { cwd: options.cwd });
  const { onStatus, signal } = options;
  let save = options.save ?? false;
  let client: ParselyClient | null = null;
  let accountError: Error | undefined;
  try {
    client = connect(options);
  } catch (error) {
    // This computer can still read the recipe.
    if (save === true || exitCodeForError(error) !== EXIT_CODES.auth) throw error;
    accountError = error as Error;
  }
  if (save === true && !client) {
    throw notSignedIn('Saving to your cookbook needs an account.');
  }

  // First the folder, so a wrong name fails before anything is saved.
  let folderId: string | undefined;
  let warning: string | undefined;
  let saveError: unknown;
  if (client && save && options.folder) {
    onStatus?.(`Resolving folder "${options.folder}"…`);
    try {
      folderId = await client.resolveFolderId(options.folder, signal);
    } catch (error) {
      const exitCode = exitCodeForError(error);
      const canGoOn = exitCode === EXIT_CODES.temporary || exitCode === EXIT_CODES.auth;
      if (save === true || signal?.aborted || !canGoOn) throw error;
      save = false;
      warning = `Not saved. ${(error as Error).message}`;
      saveError = error;
    }
  }

  let payload = classified.type === 'url' ? undefined : await readLocalInputPayload(classified, options.stdin);
  if (classified.type === 'stdin' && /^https?:\/\/\S+$/i.test(payload!.content)) {
    classified = classifyRecipeInput(payload!.content);
    payload = undefined;
  }
  const url = classified.type === 'url' ? classified.url : undefined;
  const reading = payload ? await readFileHere(payload, signal) : await readLink(url!, options);
  const { recipe, problem } = reading;
  signal?.throwIfAborted();

  const onWait = (seconds: number) => {
    onStatus?.(`Parsely is busy. Trying again in ${inWords(seconds)}…`);
  };
  const readHere = (localRecipe: Recipe, note: string | undefined): ParsePipelineResult => ({
    recipe: localRecipe, classified, saved: false, isPrivate: Boolean(payload), warning: note, saveError,
  });
  /** For a recipe that is not complete enough to save. */
  const readPartly = (localRecipe: Recipe, reason: string, cause?: Error): ParsePipelineResult => {
    if (!save) return readHere(localRecipe, reason);
    saveError = cause ? new ReadingError(reason, {}, cause) : new Error(reason);
    return readHere(localRecipe, notSavedWarning(saveError));
  };
  const fromParsely = (result: ServerReading): ParsePipelineResult => ({
    recipe: fromEphemeralRecipe(result.recipe, result),
    classified,
    saved: result.saved,
    recipeId: result.saved ? result.recipeId : undefined,
    folderId: result.folderId,
    isPrivate: result.isPrivate,
    warning: warning ?? result.warning,
    saveError: saveError ?? result.saveError,
  });

  if (recipe && !problem) {
    options.onRecipe?.(recipe);
    if (save && accountError) {
      saveError = accountError;
      return readHere(recipe, notSavedWarning(accountError));
    }
    if (!client || !save) return readHere(recipe, warning);
    onStatus?.('Saving to your Parsely cookbook…');
    try {
      return fromParsely(await upload(client, recipe, url && recipe.originalUrl, { folderId, onWait }));
    } catch (error) {
      if (save === true) throw error instanceof ParselyApiError ? withSaveHint(error) : error;
      saveError = error;
      return readHere(recipe, notSavedWarning(error));
    }
  }

  if (!client) {
    const advice = accountError?.message ?? SIGN_IN_ADVICE;
    if (recipe) return readPartly(recipe, `${problem} ${advice}`, accountError);
    if (reading.error) {
      const { message, reason, chromeMissing } = reading.error;
      const canHelp = !DEAD_LINKS.includes(reason);
      throw new ReadingError(accountError && canHelp ? `${message} ${advice}` : message, {
        noRecipe: reason === 'no-recipe', chromeMissing, signedOut: canHelp && !accountError,
      }, reading.error);
    }
    throw accountError ?? notSignedIn('Only Parsely can read this, which needs an account.');
  }

  if (problem && payload && Buffer.byteLength(payload.content) > MAX_LOCAL_TEXT_BYTES) {
    const tooLarge = `This file has no complete recipe data, and Parsely cannot read files over ${MAX_LOCAL_TEXT_BYTES / 1024} KB.`;
    if (recipe && save !== true) return readPartly(recipe, tooLarge);
    throw new Error(tooLarge);
  }

  onStatus?.(payload ? `Parsely is reading ${payload.filename ?? payload.kind}…` : 'Parsely is reading the page…');
  let result: ServerReading;
  try {
    result = await readByParsely((saveIt) => {
      const parseOptions = { save: saveIt, folderId: saveIt ? folderId : undefined, signal, onWait };
      return payload ? client.parseMultimodal(payload, parseOptions) : client.parseUrl(url!, parseOptions);
    }, save);
  } catch (error) {
    if (signal?.aborted || !(error instanceof ParselyApiError) || isOnlyAboutSaving(error)) throw error;
    if (recipe && save !== true && exitCodeForError(error) === EXIT_CODES.temporary) {
      return readPartly(recipe, `${problem} Parsely could not read the rest: ${error.message}`, error);
    }
    throw combineErrors(reading, save ? withSaveHint(error) : error);
  }
  return fromParsely(save === true ? requireSaved(result) : result);
}

/** Saves the recipe on screen as it is. */
export async function saveDisplayedRecipe(
  context: { recipe: Recipe; classified?: ClassifiedRecipeInput; sourceUrl?: string },
  options: AccountOptions & { signal?: AbortSignal } = {},
): Promise<{ recipeId?: string; isPrivate: boolean }> {
  const client = connect(options);
  if (!client) {
    throw notSignedIn();
  }
  const { recipe, classified, sourceUrl } = context;
  const folderId = options.folder ? await client.resolveFolderId(options.folder, options.signal) : undefined;
  const link = classified ? (classified.type === 'url' ? recipe.originalUrl ?? classified.url : undefined) : sourceUrl;
  const url = link && /^https?:\/\//i.test(link) ? link : undefined;
  const { recipeId, isPrivate } = await upload(client, recipe, url, { folderId });
  return { recipeId, isPrivate };
}
