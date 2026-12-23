import type { Readable } from 'node:stream';
import {
  loadCredentials,
  resolveCredentialBaseUrl,
  type CredentialStoreOptions,
} from './credentials.js';
import {
  ParselyApiError,
  ParselyClient,
  type MultimodalParsePayload,
} from './parsely-client.js';
import { fromEphemeralRecipe } from './recipe-format.js';
import {
  extractRecipeFromHtml,
  scrapeRecipe,
  type Recipe,
  type ScrapeStatus,
} from './scraper.js';
import {
  classifyRecipeInput,
  readLocalInputPayload,
  type ClassifiedRecipeInput,
} from '../utils/input.js';

export interface ParsePipelineOptions {
  save?: boolean;
  folder?: string;
  apiUrl?: string;
  onStatus?: (status: ScrapeStatus) => void;
  signal?: AbortSignal;
  cwd?: string;
  stdin?: Readable;
  stdinIsTTY?: boolean;
  credentialOptions?: CredentialStoreOptions;
  fetchImpl?: typeof fetch;
  scrapeLocalUrl?: typeof scrapeRecipe;
}

export interface ParsePipelineResult {
  recipe: Recipe;
  classified: ClassifiedRecipeInput;
  localPayload?: MultimodalParsePayload;
  saved: boolean;
  recipeId?: string;
  folderId?: string | null;
  isPrivate: boolean;
  warning?: string;
}

/** Parsely could not serve the request at all, as opposed to rejecting it. */
function isCloudUnavailable(error: unknown): boolean {
  if (error instanceof ParselyApiError) return error.status === 404 || error.status >= 500;
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return false;
  if (error.name === 'TimeoutError') return true;
  return error instanceof TypeError
    || /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network/i.test(error.message);
}

export async function resolveAndParseRecipe(
  rawInput: string | undefined,
  options: ParsePipelineOptions = {},
): Promise<ParsePipelineResult> {
  const classified = classifyRecipeInput(rawInput, {
    cwd: options.cwd,
    stdinIsTTY: options.stdinIsTTY,
  });

  const creds = loadCredentials(options.credentialOptions);
  const scrapeLocal = options.scrapeLocalUrl ?? scrapeRecipe;

  if (classified.type === 'url') {
    if (creds) {
      const client = new ParselyClient({
        apiKey: creds.apiKey,
        baseUrl: resolveCredentialBaseUrl(creds, options.apiUrl, options.credentialOptions?.env),
        fetchImpl: options.fetchImpl,
      });

      let folderId: string | undefined;
      if (options.save && options.folder) {
        options.onStatus?.({ phase: 'cloud', message: `Resolving folder "${options.folder}"…` });
        folderId = await client.resolveFolderId(options.folder, options.signal);
      }

      options.onStatus?.({
        phase: 'cloud',
        message: options.save
          ? 'Parsing and saving with Parsely cloud…'
          : 'Parsing recipe with Parsely cloud…',
      });

      try {
        const result = await client.parseUrl(classified.url, {
          save: options.save,
          folderId,
          signal: options.signal,
        });
        const recipe = fromEphemeralRecipe(result.recipe, {
          saved: result.saved,
          recipeId: result.recipeId,
          folderId: result.folderId,
          isPrivate: false,
        });
        options.onStatus?.({ phase: 'done', message: 'Recipe ready!', recipe });
        return {
          recipe,
          classified,
          saved: result.saved,
          recipeId: result.recipeId,
          folderId: result.folderId,
          isPrivate: false,
          warning: result.warning,
        };
      } catch (error) {
        // Offline / network fallback for read-only URL reads
        if (!options.save && !options.signal?.aborted && isCloudUnavailable(error)) {
          options.onStatus?.({
            phase: 'browser',
            message: 'Parsely cloud unavailable — falling back to local HTML extraction…',
          });
          const localRecipe = await scrapeLocal(classified.url, options.onStatus ?? (() => {}), options.signal);
          localRecipe.originalUrl = classified.url;
          return {
            recipe: localRecipe,
            classified,
            saved: false,
            isPrivate: false,
            warning: 'Parsed locally because Parsely cloud was unavailable.',
          };
        }
        throw error;
      }
    }

    if (options.save) {
      throw new Error(
        'Saving to your Parsely cookbook requires authentication. Run `parsely login` or set PARSELY_API_KEY.',
      );
    }

    // Unauthenticated URL path: local structured HTML extraction
    const localRecipe = await scrapeLocal(classified.url, options.onStatus ?? (() => {}), options.signal);
    localRecipe.originalUrl = classified.url;
    return {
      recipe: localRecipe,
      classified,
      saved: false,
      isPrivate: false,
    };
  }

  // Local file, data: URI, or stdin
  const payload = await readLocalInputPayload(classified, options.stdin);

  if (!creds) {
    // Allow unauthenticated local HTML/JSON extraction if Schema.org JSON-LD is present and --save is not requested
    if (!options.save && (payload.kind === 'html' || payload.kind === 'json')) {
      const html = payload.kind === 'html'
        ? payload.content
        : `<script type="application/ld+json">${payload.content}</script>`;
      const extracted = extractRecipeFromHtml(html);
      if (extracted?.recipeIngredient?.length || extracted?.recipeInstructions?.length) {
        options.onStatus?.({ phase: 'done', message: 'Recipe extracted locally!', recipe: extracted });
        return {
          recipe: extracted,
          classified,
          localPayload: payload,
          saved: false,
          isPrivate: true,
        };
      }
    }

    throw new Error(
      'Local file, image, PDF, and stdin parsing requires a Parsely account. Run `parsely login` or set PARSELY_API_KEY.',
    );
  }

  const client = new ParselyClient({
    apiKey: creds.apiKey,
    baseUrl: resolveCredentialBaseUrl(creds, options.apiUrl, options.credentialOptions?.env),
    fetchImpl: options.fetchImpl,
  });

  let folderId: string | undefined;
  if (options.save && options.folder) {
    options.onStatus?.({ phase: 'cloud', message: `Resolving folder "${options.folder}"…` });
    folderId = await client.resolveFolderId(options.folder, options.signal);
  }

  options.onStatus?.({
    phase: 'cloud',
    message: options.save
      ? `Extracting and saving ${payload.filename ?? payload.kind} privately…`
      : `Extracting recipe from ${payload.filename ?? payload.kind}…`,
  });

  const result = await client.parseMultimodal(payload, {
    save: options.save,
    folderId,
    signal: options.signal,
  });

  const recipe = fromEphemeralRecipe(result.recipe, {
    saved: result.saved,
    recipeId: result.recipeId,
    folderId: result.folderId,
    isPrivate: true,
  });
  options.onStatus?.({ phase: 'done', message: 'Recipe ready!', recipe });

  return {
    recipe,
    classified,
    localPayload: payload,
    saved: result.saved,
    recipeId: result.recipeId,
    folderId: result.folderId,
    isPrivate: true,
  };
}

export async function saveDisplayedRecipe(
  context: {
    recipe: Recipe;
    classified?: ClassifiedRecipeInput;
    localPayload?: MultimodalParsePayload;
    sourceUrl?: string;
  },
  options: {
    folder?: string;
    apiUrl?: string;
    credentialOptions?: CredentialStoreOptions;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<{ recipeId?: string; isPrivate: boolean }> {
  const creds = loadCredentials(options.credentialOptions);
  if (!creds) {
    throw new Error('Not logged in. Run `parsely login` or set PARSELY_API_KEY to save recipes.');
  }

  const client = new ParselyClient({
    apiKey: creds.apiKey,
    baseUrl: resolveCredentialBaseUrl(creds, options.apiUrl, options.credentialOptions?.env),
    fetchImpl: options.fetchImpl,
  });

  let folderId: string | undefined;
  if (options.folder) {
    folderId = await client.resolveFolderId(options.folder, options.signal);
  }

  if (context.classified?.type === 'url' || (!context.localPayload && context.sourceUrl && /^https?:\/\//i.test(context.sourceUrl))) {
    const url = context.classified?.type === 'url' ? context.classified.url : context.sourceUrl!;
    const result = await client.parseUrl(url, {
      save: true,
      folderId,
      signal: options.signal,
    });
    if (!result.saved) {
      throw new Error(result.warning ?? 'Parsely did not save this recipe.');
    }
    return { recipeId: result.recipeId, isPrivate: false };
  }

  if (context.localPayload) {
    const result = await client.parseMultimodal(context.localPayload, {
      save: true,
      folderId,
      signal: options.signal,
    });
    return { recipeId: result.recipeId, isPrivate: true };
  }

  throw new Error('Cannot save this recipe: missing original source URL or local payload.');
}
