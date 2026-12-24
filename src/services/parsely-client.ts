import { createRequire } from 'node:module';
import { DEFAULT_PARSELY_API_URL, isValidParselyApiKey } from './credentials.js';
import type { CreateRecipeInput, EditRecipeInput } from '../cookbook-commands.js';
import { CliError, EXIT_CODES, ParselyApiError } from '../utils/errors.js';
import { sanitizeJsonStrings } from '../utils/helpers.js';

const { version: CLI_VERSION } = createRequire(import.meta.url)('../../package.json') as { version: string };

const MCP_TIMEOUT_MS = 20_000;
const PARSE_TIMEOUT_MS = 45_000;
export const MAX_RECIPE_PAGE_SIZE = 20;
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
  } | null;
  tags?: string[] | null;
  rating?: number | null;
  reviewCount?: number | null;
  yieldText?: string | null;
  yieldQuantity?: number | null;
  yieldUnit?: string | null;
  ingredientSections?: string[];
  instructionSections?: string[];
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
  } | null;
  difficulty: string | null;
  notes?: string | null;
  personalNotes?: string | null;
  yieldText?: string | null;
  yieldQuantity?: number | null;
  yieldUnit?: string | null;
  ingredientSections?: string[];
  instructionSections?: string[];
  video?: EphemeralRecipePayload['video'];
  truncated: boolean;
  revision: string;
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
  service_unavailable: 'Parsely is temporarily unavailable. Please try again.',
  not_found: 'This Parsely server does not offer the CLI connection.',
};

/** Turn a failed parse response into an error that says what to do and keeps the server's code. */
function parseError(body: Record<string, unknown> | null, status: number, label: string, noEndpoint: string): ParselyApiError {
  const error = typeof body?.error === 'string' ? body.error : undefined;
  const code = error && /^[a-z]+(_[a-z]+)*$/.test(error) ? error : undefined;
  if (error && !code) {
    // These endpoints word their errors, so this is the only sign of a missing folder.
    return new ParselyApiError(error, status, error === 'Folder not found.' ? 'invalid_folder' : undefined);
  }

  let message = code && ERROR_CODE_MESSAGES[code];
  if (status === 404) message = noEndpoint;
  else if (code === 'not_found') message = 'Parsely could not find this recipe or folder.';
  return new ParselyApiError(message ?? `${label} (${code ?? `HTTP ${status}`}).`, status, code);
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
      throw new ParselyApiError(
        timeout.aborted
          ? `${host} took too long to respond. Please try again.`
          : `Could not reach ${host}. Check your internet connection.`,
        0,
        'network',
      );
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
      throw new ParselyApiError(errorMessage, response.status, typeof body?.error === 'string' ? body.error : undefined);
    }

    if (!body || typeof body !== 'object') {
      // Like a bad gateway: the server may have acted, but its answer is lost.
      throw new ParselyApiError('Parsely sent an answer that could not be read.', 502);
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
        if (structured.ok === false && structured.error && typeof structured.error === 'object') {
          const err = structured.error as { code?: string; message?: string };
          throw new ParselyApiError(err.message ?? `Tool ${name} failed`, 400, err.code);
        }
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
          if (parsed.ok === false && parsed.error && typeof parsed.error === 'object') {
            const err = parsed.error as { code?: string; message?: string };
            throw new ParselyApiError(err.message ?? `Tool ${name} failed`, 400, err.code);
          }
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

  /**
   * Call a tool that changes the cookbook. The server hides these tools from
   * read-only keys and answers bad arguments in protocol terms, so explain both.
   */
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
        throw new ParselyApiError(
          'This API key is read-only. Create a key with full access in Parsely under Settings > AI apps, then run `parsely login`.',
          403,
          'insufficient_scope',
        );
      }
      const [, details] = error.message.match(/^MCP error -32602: Input validation error: Invalid arguments for tool \S+: ([\s\S]+)$/) ?? [];
      if (details) {
        throw new ParselyApiError(`Parsely did not accept this input: ${details}`, 400, 'invalid_request');
      }
      if (error.message === 'The cookbook tool input is invalid.') {
        throw new ParselyApiError(invalidMessage, error.status, error.code);
      }
      throw error;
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
    return await this.callMcpTool<ConnectionStatusResult>('parsely_connection_status', {}, signal);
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
    return await this.callMcpTool('parsely_list_recipes', args, signal);
  }

  async searchRecipes(
    query: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<{ query: string; recipes: CookbookRecipeSummary[] }> {
    const args: Record<string, unknown> = { query };
    if (limit !== undefined) args.limit = limit;
    return await this.callMcpTool('parsely_search_recipes', args, signal);
  }

  async getRecipe(recipeId: string, signal?: AbortSignal): Promise<{ recipe: CookbookRecipeDetail }> {
    return await this.callMcpTool('parsely_get_recipe', { recipeId }, signal);
  }

  async listFolders(
    options: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ folders: CookbookFolderSummary[]; nextCursor: string | null; hasMore: boolean }> {
    const args: Record<string, unknown> = {};
    if (options.limit !== undefined) args.limit = options.limit;
    if (options.cursor) args.cursor = options.cursor;
    return await this.callMcpTool('parsely_list_folders', args, signal);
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
      return await this.callWriteTool('parsely_edit_recipe', { recipeId, ...input }, INVALID_RECIPE_INPUT);
    } catch (error) {
      if (error instanceof ParselyApiError && error.code === 'conflict') {
        throw new ParselyApiError(
          `The recipe changed since you read it. Run \`parsely get ${recipeId} --json\` again and redo the edit.`,
          error.status,
          error.code,
        );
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
        throw new ParselyApiError('Parsely sent an answer that could not be read.', 502);
      }
      return result;
    } catch (error) {
      if (
        error instanceof ParselyApiError
        && (error.code === 'network' || error.code === 'service_unavailable' || error.status >= 500)
      ) {
        // Creating twice makes two recipes, and the first request may have landed.
        throw new ParselyApiError(
          `${error.message} Check \`parsely list\` before you retry, in case the recipe was already created.`,
          error.status,
          error.code,
        );
      }
      throw error;
    }
  }

  async removeRecipe(recipeId: string): Promise<{ recipeId: string; title: string; removed: true }> {
    return await this.callWriteTool('parsely_remove_recipe', { recipeId }, INVALID_RECIPE_INPUT);
  }

  async updateRecipe(
    recipeId: string,
    patch: {
      folderId?: string | null;
      isFavorite?: boolean;
      isPinned?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{ recipeId: string; folderId: string | null; changed: boolean }> {
    return await this.callWriteTool('parsely_update_recipe', { recipeId, ...patch }, INVALID_RECIPE_INPUT, signal);
  }

  async parseUrl(
    url: string,
    options: { save?: boolean; folderId?: string; signal?: AbortSignal } = {},
  ): Promise<CloudParseResult> {
    const response = await this.post('/api/parse', {
      url,
      returnData: true,
      autoSave: Boolean(options.save),
      ...(options.folderId ? { folderId: options.folderId } : {}),
    }, PARSE_TIMEOUT_MS, options.signal);

    const body = (sanitizeJsonStrings(await response.json().catch(() => null))) as Record<string, unknown> | null;
    if (!response.ok || !body || body.success !== true) {
      throw parseError(
        body,
        response.status,
        'Parsely cloud parse failed',
        'This Parsely server cannot read recipe links. Check the API URL.',
      );
    }

    const recipe = extractRecipePayloadFromParseBody(body, url);
    return {
      recipe,
      saved: body.autoSaved === true,
      recipeId: typeof body.recipeId === 'string' ? body.recipeId : undefined,
      folderId: options.folderId ?? null,
      isPrivate: false,
      warning: typeof body.warning === 'string' ? body.warning : undefined,
    };
  }

  async parseMultimodal(
    payload: MultimodalParsePayload,
    options: { save?: boolean; folderId?: string; signal?: AbortSignal } = {},
  ): Promise<CloudParseResult> {
    const response = await this.post('/api/parse/multimodal', {
      kind: payload.kind,
      mimeType: payload.mimeType,
      content: payload.content,
      ...(payload.filename ? { filename: payload.filename } : {}),
      save: Boolean(options.save),
      ...(options.folderId ? { folderId: options.folderId } : {}),
    }, PARSE_TIMEOUT_MS, options.signal);

    const body = (sanitizeJsonStrings(await response.json().catch(() => null))) as Record<string, unknown> | null;
    if (!response.ok || !body || body.success !== true || !body.recipe || typeof body.recipe !== 'object') {
      throw parseError(
        body,
        response.status,
        'Parsely could not read this input',
        'This Parsely server cannot read files or pasted text yet.',
      );
    }

    return {
      recipe: body.recipe as EphemeralRecipePayload,
      saved: body.saved === true,
      recipeId: typeof body.recipeId === 'string' ? body.recipeId : undefined,
      folderId: typeof body.folderId === 'string' ? body.folderId : null,
      isPrivate: true,
      warning: typeof body.warning === 'string' ? body.warning : undefined,
    };
  }
}

function extractRecipePayloadFromParseBody(
  body: Record<string, unknown>,
  fallbackUrl: string,
): EphemeralRecipePayload {
  const rawRecipe = body.recipe;
  if (rawRecipe && typeof rawRecipe === 'object') {
    const record = rawRecipe as Record<string, unknown>;
    // Cached /api/parse responses wrap the 22-field recipe inside `recipe.data`
    if (record.data && typeof record.data === 'object') {
      const inner = record.data as Record<string, unknown>;
      return {
        ...(inner as unknown as EphemeralRecipePayload),
        title: typeof inner.title === 'string'
          ? inner.title
          : (typeof record.title === 'string' ? record.title : 'Untitled Recipe'),
        originalUrl: typeof inner.originalUrl === 'string'
          ? inner.originalUrl
          : (typeof record.url === 'string' ? record.url : fallbackUrl),
      };
    }
    return rawRecipe as EphemeralRecipePayload;
  }

  throw new ParselyApiError('Parsely cloud parse returned no recipe payload.', 502);
}
