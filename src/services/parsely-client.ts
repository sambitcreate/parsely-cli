import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_PARSELY_API_URL, isValidParselyApiKey } from './credentials.js';
import { CliError, EXIT_CODES, ParselyApiError, recipeChanged, withWait } from '../utils/errors.js';
import { sanitizeJsonStrings } from '../utils/helpers.js';

const { version: CLI_VERSION } = createRequire(import.meta.url)('../../package.json') as { version: string };

const MCP_TIMEOUT_MS = 20_000;
/** Parsely stops reading after 30 seconds itself. */
const PARSE_TIMEOUT_MS = 32_000;
/** The longest wait that is not worth bothering anyone with. */
const MAX_OWN_WAIT_SECONDS = 10;
const FOLDER_PAGE_SIZE = 100;

export type McpConnectionAccess = 'identity-only' | 'cookbook-read' | 'cookbook-read-write';

export interface ConnectionStatusResult {
  authenticated: true;
  credential: 'oauth' | 'api_key';
  access: McpConnectionAccess;
  expiresAt?: number;
}

export interface EphemeralRecipePayload {
  id: string;
  title: string;
  description?: string | null;
  prepTime: number;
  cookTime: number;
  totalTime: number;
  servings: number | null;
  ingredients: Array<{ id: string; text: string; checked: boolean; section?: string }>;
  instructions: Array<{ id: string; step: number; text: string; section?: string }>;
  originalUrl?: string | null;
  imageUrl?: string | null;
  nutrition?: {
    calories?: string | null;
    fatContent?: string | null;
    proteinContent?: string | null;
    carbohydrateContent?: string | null;
    fiberContent?: string | null;
    sugarContent?: string | null;
    sodiumContent?: string | null;
    servingSize?: string | null;
  } | null;
  tags?: string[] | null;
  rating?: number | null;
  reviewCount?: number | null;
  notes?: string | null;
  yieldText?: string | null;
  yieldQuantity?: number | null;
  yieldUnit?: string | null;
  video?: {
    name?: string | null;
    description?: string | null;
    url?: string | null;
    contentUrl?: string | null;
    embedUrl?: string | null;
    thumbnailUrl?: string | null;
    duration?: string | null;
    uploadDate?: string | null;
  } | null;
  createdAt: string;
}

export interface CookbookRecipeSummary {
  recipeId: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  folderId: string | null;
  isFavorite: boolean;
  isPinned: boolean;
  selectedServings: number | null;
  totalTimeMinutes: number | null;
  tags: string[];
  createdAt: number;
  updatedAt: number;
}

export interface CookbookRecipeDetail extends CookbookRecipeSummary {
  sourceUrl: string | null;
  prepTimeMinutes: number | null;
  cookTimeMinutes: number | null;
  servings: number | null;
  ingredients: Array<{ id: string; text: string; checked: boolean; section?: string }>;
  instructions: Array<{ id: string; step: number; text: string; section?: string }>;
  nutrition: {
    calories?: string;
    fatContent?: string;
    proteinContent?: string;
    carbohydrateContent?: string;
    fiberContent?: string;
    sugarContent?: string;
    sodiumContent?: string;
    servingSize?: string;
  } | null;
  difficulty: string | null;
  notes?: string | null;
  personalNotes?: string | null;
  yieldText?: string | null;
  yieldQuantity?: number | null;
  yieldUnit?: string | null;
  video?: EphemeralRecipePayload['video'];
  truncated: boolean;
  revision: string;
}

/** The fields that `parsely_edit_recipe` takes. */
export interface EditRecipeInput {
  title?: string;
  description?: string;
  notes?: string;
  personalNotes?: string;
  servings?: number;
  ingredients?: string[];
  instructions?: string[];
  expectedRevision?: string;
}

/** The fields that `parsely_create_recipe` takes. */
export interface CreateRecipeInput {
  title: string;
  description?: string;
  servings?: number;
  prepTimeMinutes?: number;
  cookTimeMinutes?: number;
  totalTimeMinutes?: number;
  ingredients: string[];
  instructions: string[];
  tags?: string[];
  sourceNotes?: string;
  folderId?: string;
}

export interface CookbookFolderSummary {
  folderId: string;
  name: string;
  createdAt: number;
}

export type MultimodalKind = 'text' | 'markdown' | 'html' | 'json' | 'image' | 'pdf';

export interface MultimodalParsePayload {
  kind: MultimodalKind;
  mimeType: string;
  content: string;
  filename?: string;
}

export interface CloudParseResult {
  recipe: EphemeralRecipePayload;
  saved: boolean;
  recipeId?: string;
  folderId?: string | null;
  isPrivate: boolean;
  warning?: string;
}

interface ParseOptions {
  /** What to say about an error that Parsely does not explain. */
  failure?: string;
  save?: boolean;
  folderId?: string;
  signal?: AbortSignal;
  /** Called when the server is busy and this waits to ask again. */
  onWait?: (seconds: number) => void;
}

export interface ParselyClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  clientVersion?: string;
}

/** The server answers auth failures with bare codes; say what to do instead. */
const ERROR_CODE_MESSAGES: Record<string, string> = {
  unauthorized: 'Parsely rejected this API key. Run `parsely login` with a new key.',
  invalid_token: 'Parsely rejected this API key. It may be expired or revoked. Run `parsely login` with a new key.',
  insufficient_scope: 'This API key does not have the access this command needs.',
  rate_limited: 'Too many requests. Please try again shortly.',
  read_only: 'This key is read only. Create one with Full access to save recipes.',
  service_unavailable: 'Parsely is temporarily unavailable. Please try again.',
  not_found: 'This Parsely server does not offer the CLI connection.',
};

const UNREADABLE_ANSWER = 'Parsely sent an answer that could not be read.';

type Json = Record<string, unknown>;

/** Seconds to wait, from `Retry-After`, `retryAfter`, or the moment (in ms) at which a limit ends. */
function readWait(headers: Headers, body: Json | null): number | undefined {
  const until = typeof body?.reset === 'number' ? (body.reset - Date.now()) / 1000 : undefined;
  for (const value of [headers.get('retry-after'), body?.retryAfter, until]) {
    const seconds = Math.ceil(Number(value ?? NaN));
    if (Number.isFinite(seconds)) return Math.max(1, seconds);
  }
  return undefined;
}

/** The connection was there and broke, so the server may have acted on the request. */
const BROKEN_CONNECTIONS = ['UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'ECONNRESET', 'EPIPE'];

/** Turn a failed parse response into an error that says what to do and keeps the server's code. */
function parseError(response: Response, body: Json | null, label: string, noEndpoint: string): ParselyApiError {
  const { status } = response;
  const wait = readWait(response.headers, body);
  const error = typeof body?.error === 'string' ? body.error : undefined;
  if (response.ok && !error) return new ParselyApiError(UNREADABLE_ANSWER, 502, 'unreadable');
  // A gateway speaks for a server that may have done its work.
  if (status >= 500 && !error) return new ParselyApiError(withWait(`Parsely did not answer (HTTP ${status}).`, wait), status, 'no_answer', wait);

  let code = error && /^[a-z]+(_[a-z]+)*$/.test(error) ? error : undefined;
  if (error && !code) {
    // These endpoints word their errors, so the words are the only sign of what is wrong.
    if (error === 'Folder not found.') code = 'invalid_folder';
    else if (status === 401) code = 'invalid_token';
    else if (status === 403 && /read-only/i.test(error)) code = 'read_only';
    // Parsely read the recipe, or could have, without saving it.
    else if (/\bsaved?\b/i.test(error)) code = 'not_saved';
    return new ParselyApiError(withWait((code && ERROR_CODE_MESSAGES[code]) ?? error, wait), status, code, wait);
  }

  let message = code && ERROR_CODE_MESSAGES[code];
  if (status === 404) message = noEndpoint;
  else if (code === 'not_found') message = 'Parsely could not find this recipe or folder.';
  return new ParselyApiError(withWait(message ?? `${label} (${code ?? `HTTP ${status}`}).`, wait), status, code, wait);
}

/** The error a tool reported, when it reported one. */
function toolError(result: Json, name: string): ParselyApiError | undefined {
  if (result.ok !== false || !result.error || typeof result.error !== 'object') return undefined;
  const { message, code, retryAfterSeconds } = result.error as { message?: string; code?: string; retryAfterSeconds?: number };
  return new ParselyApiError(withWait(message ?? `Tool ${name} failed`, retryAfterSeconds), 400, code, retryAfterSeconds);
}

/** Tries once more when the server asks for a short wait. Only for requests that can be repeated safely. */
async function retryOnce<T>(
  request: () => Promise<T>,
  { signal, onWait }: { signal?: AbortSignal; onWait?: (seconds: number) => void } = {},
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const seconds = error instanceof ParselyApiError ? error.retryAfterSeconds : undefined;
    if (seconds === undefined || seconds > MAX_OWN_WAIT_SECONDS) throw error;
    onWait?.(seconds);
    await sleep(seconds * 1000, undefined, { signal });
    return await request();
  }
}

const INVALID_INPUT = 'The cookbook tool input is invalid.';

/** Parsely answers bad arguments in protocol terms, so say what it did not accept. `inWords` replaces an answer that names nothing. */
function explainInput(error: ParselyApiError, inWords = INVALID_INPUT): ParselyApiError {
  const [, details] = error.message.match(/^MCP error -32602: Input validation error: Invalid arguments for tool \S+: ([\s\S]+)$/) ?? [];
  if (details) return new ParselyApiError(`Parsely did not accept this input: ${details}`, 400, 'invalid_request');
  return error.message === INVALID_INPUT ? new ParselyApiError(inWords, error.status, error.code) : error;
}

/** Parsely calls an ID that it cannot read invalid, and not unknown. */
async function onRecipe<T>(recipeId: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof ParselyApiError) || error.status === 404) throw error;
    const isBadId = error.message === INVALID_INPUT || /^Parsely did not accept this input: .*\brecipeId\b/s.test(error.message);
    if (error.code !== 'not_found' && !isBadId) throw error;
    throw new ParselyApiError(
      `No recipe with the ID "${recipeId}" in your cookbook. Find IDs with \`parsely list\` or \`parsely search\`.`,
      400,
      'not_found',
    );
  }
}

const INVALID_FOLDER_NAME = 'Parsely did not accept this folder name.';
const INVALID_RECIPE_INPUT = 'Parsely did not accept this recipe ID or its new values.';

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

export class ParselyClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly clientVersion: string;
  private rpcId = 0;

  constructor(options: ParselyClientOptions) {
    this.apiKey = options.apiKey.trim();
    if (!isValidParselyApiKey(this.apiKey)) {
      throw new CliError(
        'Invalid Parsely API key format. Expected a key starting with "parsely_mcp_v1_".',
        EXIT_CODES.auth,
      );
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_PARSELY_API_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clientVersion = options.clientVersion ?? CLI_VERSION;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'X-Parsely-Client': 'cli',
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  /** POST with a deadline. Redirects are refused so the key stays on this host. */
  private async post(
    path: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: this.authHeaders(headers),
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const { host } = new URL(this.baseUrl);
      if (timeout.aborted) throw new ParselyApiError(`${host} took too long to respond. Please try again.`, 0, 'timeout');
      const reason = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code ?? '';
      throw BROKEN_CONNECTIONS.includes(reason)
        ? new ParselyApiError(`The connection to ${host} broke before it answered.`, 0, 'no_answer')
        : new ParselyApiError(`Could not reach ${host}. Check your internet connection.`, 0, 'network');
    }
    if (response.status >= 300 && response.status < 400) {
      throw new ParselyApiError(
        `${new URL(this.baseUrl).origin} redirected the request, so your API key was not sent on. Check the API URL.`,
        response.status,
        'redirect',
      );
    }
    return response;
  }

  private async mcpRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    const id = ++this.rpcId;
    const response = await this.post(
      '/mcp',
      { jsonrpc: '2.0', id, method, params },
      MCP_TIMEOUT_MS,
      signal,
      { Accept: 'application/json, text/event-stream' },
    );

    const body = (sanitizeJsonStrings(await response.json().catch(() => null))) as
      | (JsonRpcResponse & { error?: string | { code?: number; message?: string } })
      | null;

    if (!response.ok) {
      const errorMessage = typeof body?.error === 'string'
        ? ERROR_CODE_MESSAGES[body.error] ?? body.error
        : body?.error?.message ?? `Parsely MCP request failed (HTTP ${response.status}).`;
      const wait = readWait(response.headers, body as Json | null);
      throw new ParselyApiError(
        withWait(errorMessage, wait), response.status, typeof body?.error === 'string' ? body.error : undefined, wait,
      );
    }

    if (!body || typeof body !== 'object') {
      // Like a bad gateway: the server may have acted, but its answer is lost.
      throw new ParselyApiError(UNREADABLE_ANSWER, 502, 'unreadable');
    }

    if (body.error && typeof body.error === 'object') {
      throw new ParselyApiError(
        body.error.message ?? 'Parsely MCP error',
        response.status,
      );
    }

    return body;
  }

  private async callMcpTool<T>(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const rpc = await this.mcpRequest('tools/call', { name, arguments: args }, signal);
    const result = rpc.result;
    const structured = result?.structuredContent;

    if (structured && typeof structured === 'object') {
      if ('ok' in structured) {
        if (structured.ok === true && 'data' in structured) {
          return structured.data as T;
        }
        const error = toolError(structured, name);
        if (error) throw error;
      }
      return structured as T;
    }

    const firstText = result?.content?.find((item) => item.type === 'text' && item.text)?.text;
    if (firstText) {
      try {
        const parsed = sanitizeJsonStrings(JSON.parse(firstText) as Record<string, unknown>);
        if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
          if (parsed.ok === true && 'data' in parsed) {
            return parsed.data as T;
          }
          const error = toolError(parsed, name);
          if (error) throw error;
        }
        return parsed as T;
      } catch (err) {
        if (err instanceof ParselyApiError) throw err;
      }
    }

    if (result?.isError) {
      throw new ParselyApiError(firstText ?? `MCP tool ${name} failed`, 400);
    }

    throw new ParselyApiError(`Unexpected MCP response for ${name}`, 502);
  }

  private async callReadTool<T>(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    invalidMessage?: string,
  ): Promise<T> {
    try {
      return await retryOnce(() => this.callMcpTool<T>(name, args, signal), { signal });
    } catch (error) {
      throw error instanceof ParselyApiError ? explainInput(error, invalidMessage) : error;
    }
  }

  /** Call a tool that changes the cookbook. The server hides these tools from read-only keys, so explain that. */
  private async callWriteTool<T>(
    name: string,
    args: Record<string, unknown>,
    invalidMessage: string,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await this.callMcpTool<T>(name, args, signal);
    } catch (error) {
      if (!(error instanceof ParselyApiError)) throw error;
      if (error.message === `MCP error -32602: Tool ${name} not found`) {
        const { access } = await this.checkConnectionStatus(signal);
        if (access === 'cookbook-read-write') {
          throw new ParselyApiError('This Parsely server does not support this command yet.', 400, 'unsupported');
        }
        throw new ParselyApiError(ERROR_CODE_MESSAGES.read_only!, 403, 'read_only');
      }
      throw explainInput(error, invalidMessage);
    }
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    try {
      await this.mcpRequest(
        'initialize',
        {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: {
            name: 'parsely-cli',
            title: 'Parsely CLI',
            version: this.clientVersion,
          },
        },
        signal,
      );
    } catch {
      // Best-effort client identification for Settings -> AI apps.
    }
  }

  async checkConnectionStatus(signal?: AbortSignal): Promise<ConnectionStatusResult> {
    return await this.callReadTool<ConnectionStatusResult>('parsely_connection_status', {}, signal);
  }

  async listRecipes(
    options: {
      limit?: number;
      cursor?: string;
      folderId?: string;
      favoritesOnly?: boolean;
      pinnedOnly?: boolean;
    } = {},
    signal?: AbortSignal,
  ): Promise<{ recipes: CookbookRecipeSummary[]; nextCursor: string | null; hasMore: boolean }> {
    const args: Record<string, unknown> = {};
    if (options.limit !== undefined) args.limit = options.limit;
    if (options.cursor) args.cursor = options.cursor;
    if (options.folderId) args.folderId = options.folderId;
    if (options.favoritesOnly) args.favoritesOnly = true;
    if (options.pinnedOnly) args.pinnedOnly = true;
    return await this.callReadTool('parsely_list_recipes', args, signal, options.cursor
      ? 'Parsely did not accept this --cursor. List again without it, and then use the new "nextCursor".'
      : undefined);
  }

  async searchRecipes(
    query: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<{ query: string; recipes: CookbookRecipeSummary[] }> {
    const args: Record<string, unknown> = { query };
    if (limit !== undefined) args.limit = limit;
    return await this.callReadTool('parsely_search_recipes', args, signal);
  }

  async getRecipe(recipeId: string, signal?: AbortSignal): Promise<{ recipe: CookbookRecipeDetail }> {
    return await onRecipe(recipeId, this.callReadTool('parsely_get_recipe', { recipeId }, signal));
  }

  async listFolders(
    options: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ folders: CookbookFolderSummary[]; nextCursor: string | null; hasMore: boolean }> {
    const args: Record<string, unknown> = {};
    if (options.limit !== undefined) args.limit = options.limit;
    if (options.cursor) args.cursor = options.cursor;
    return await this.callReadTool('parsely_list_folders', args, signal);
  }

  async listAllFolders(signal?: AbortSignal): Promise<CookbookFolderSummary[]> {
    const folders: CookbookFolderSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.listFolders({ limit: FOLDER_PAGE_SIZE, cursor }, signal);
      folders.push(...page.folders);
      cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor);
    return folders;
  }

  /** Find a folder by ID, exact name, or name ignoring case. */
  async resolveFolder(folderNameOrId: string, signal?: AbortSignal): Promise<CookbookFolderSummary> {
    const trimmed = folderNameOrId.trim();
    const folders = await this.listAllFolders(signal);

    const exact = folders.find((folder) => folder.folderId === trimmed)
      ?? folders.find((folder) => folder.name.trim() === trimmed);
    if (exact) return exact;

    const lower = trimmed.toLowerCase();
    const matches = folders.filter((folder) => folder.name.trim().toLowerCase() === lower);
    if (matches.length > 1) {
      throw new ParselyApiError(
        `More than one folder is named "${trimmed}". Match the capitals exactly, or use an ID from \`parsely folders\`.`,
        400,
        'ambiguous_folder',
      );
    }
    if (matches[0]) return matches[0];

    throw new ParselyApiError(
      `Folder "${trimmed}" not found in your Parsely cookbook.`,
      404,
      'invalid_folder',
    );
  }

  async resolveFolderId(folderNameOrId: string, signal?: AbortSignal): Promise<string> {
    return (await this.resolveFolder(folderNameOrId, signal)).folderId;
  }

  async createFolder(name: string): Promise<{ folder: CookbookFolderSummary; created: boolean }> {
    return await this.callWriteTool('parsely_create_folder', { name }, INVALID_FOLDER_NAME);
  }

  async renameFolder(folderId: string, name: string): Promise<{ folder: CookbookFolderSummary; changed: boolean }> {
    return await this.callWriteTool('parsely_rename_folder', { folderId, name }, INVALID_FOLDER_NAME);
  }

  async deleteFolder(folderId: string): Promise<{ folderId: string; name: string; deleted: true }> {
    return await this.callWriteTool('parsely_delete_folder', { folderId }, 'Parsely did not accept this folder ID.');
  }

  async editRecipe(
    recipeId: string,
    input: EditRecipeInput,
  ): Promise<{ recipe: CookbookRecipeDetail; changed: boolean }> {
    try {
      return await onRecipe(
        recipeId, this.callWriteTool('parsely_edit_recipe', { recipeId, ...input }, INVALID_RECIPE_INPUT),
      );
    } catch (error) {
      if (error instanceof ParselyApiError && error.code === 'conflict') {
        throw recipeChanged(recipeId);
      }
      throw error;
    }
  }

  async createRecipe(input: CreateRecipeInput): Promise<{ recipe: CookbookRecipeDetail }> {
    try {
      const result = await this.callWriteTool<{ recipe: CookbookRecipeDetail } | null>(
        'parsely_create_recipe',
        { ...input },
        INVALID_RECIPE_INPUT,
      );
      if (!result?.recipe?.recipeId) {
        throw new ParselyApiError(UNREADABLE_ANSWER, 502, 'unreadable');
      }
      return result;
    } catch (error) {
      if (
        error instanceof ParselyApiError
        && (error.status === 0 || error.code === 'service_unavailable' || error.status >= 500)
      ) {
        // Creating twice makes two recipes, and the first request may have landed.
        throw new ParselyApiError(
          `${error.message} Check \`parsely list\` before you retry, in case the recipe was already created.`,
          error.status,
          error.code,
          error.retryAfterSeconds,
        );
      }
      throw error;
    }
  }

  async removeRecipe(recipeId: string): Promise<{ recipeId: string; title: string; removed: true }> {
    return await onRecipe(recipeId, this.callWriteTool('parsely_remove_recipe', { recipeId }, INVALID_INPUT));
  }

  async updateRecipe(
    recipeId: string,
    patch: {
      folderId?: string | null;
      isFavorite?: boolean;
      isPinned?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{ recipeId: string; folderId: string | null; isFavorite: boolean; isPinned: boolean; changed: boolean }> {
    return await onRecipe(
      recipeId, this.callWriteTool('parsely_update_recipe', { recipeId, ...patch }, INVALID_INPUT, signal),
    );
  }

  /** Sends a request to read a recipe. Asking twice is safe: Parsely updates the copy it saved before. */
  private async parse(
    path: string,
    body: Json,
    { signal, onWait }: ParseOptions,
    label: string,
    noEndpoint: string,
  ): Promise<Json> {
    return await retryOnce(async () => {
      const response = await this.post(path, body, PARSE_TIMEOUT_MS, signal);
      const answer = sanitizeJsonStrings(await response.json().catch(() => null)) as Json | null;
      if (!response.ok || answer?.success !== true || !answer.recipe || typeof answer.recipe !== 'object') {
        throw parseError(response, answer, label, noEndpoint);
      }
      return answer;
    }, { signal, onWait });
  }

  /** Reads a link. With `html`, Parsely reads that page instead of visiting the link, and saves a private copy. */
  async parseUrl(url: string, options: ParseOptions & { html?: string } = {}): Promise<CloudParseResult> {
    const body = await this.parse('/api/parse', {
      url,
      ...(options.html === undefined ? {} : { html: options.html }),
      returnData: true,
      autoSave: Boolean(options.save),
      ...(options.folderId ? { folderId: options.folderId } : {}),
    }, options, options.failure ?? 'Parsely cloud parse failed', 'This Parsely server cannot read recipe links. Check the API URL.');

    return {
      recipe: extractRecipePayload(body.recipe as Json, url),
      saved: body.autoSaved === true,
      recipeId: typeof body.recipeId === 'string' ? body.recipeId : undefined,
      // The server does not say where a recipe that was saved before is filed.
      folderId: options.folderId ?? null,
      isPrivate: options.html !== undefined,
      warning: typeof body.warning === 'string' ? body.warning : undefined,
    };
  }

  async parseMultimodal(payload: MultimodalParsePayload, options: ParseOptions = {}): Promise<CloudParseResult> {
    const body = await this.parse('/api/parse/multimodal', {
      kind: payload.kind,
      mimeType: payload.mimeType,
      content: payload.content,
      ...(payload.filename ? { filename: payload.filename } : {}),
      save: Boolean(options.save),
      ...(options.folderId ? { folderId: options.folderId } : {}),
    }, options, options.failure ?? 'Parsely could not read this input', 'This Parsely server cannot read files or pasted text yet.');

    return {
      recipe: body.recipe as unknown as EphemeralRecipePayload,
      saved: body.saved === true,
      recipeId: typeof body.recipeId === 'string' ? body.recipeId : undefined,
      folderId: typeof body.folderId === 'string' ? body.folderId : null,
      isPrivate: true,
      warning: typeof body.warning === 'string' ? body.warning : undefined,
    };
  }
}

/** /api/parse puts most of the recipe inside `data`, next to its title and picture. */
function extractRecipePayload(recipe: Json, url: string): EphemeralRecipePayload {
  if (!recipe.data || typeof recipe.data !== 'object') return recipe as unknown as EphemeralRecipePayload;
  return {
    ...recipe.data,
    title: recipe.title ?? 'Untitled Recipe',
    imageUrl: recipe.image,
    originalUrl: recipe.url ?? url,
  } as EphemeralRecipePayload;
}
