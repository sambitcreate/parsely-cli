import { DEFAULT_PARSELY_API_URL } from './credentials.js';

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
  ingredients: Array<{ id: string; text: string; checked: boolean }>;
  instructions: Array<{ id: string; step: number; text: string }>;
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
  ingredients: Array<{ id: string; text: string; checked: boolean }>;
  instructions: Array<{ id: string; step: number; text: string }>;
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

export class ParselyApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ParselyApiError';
  }
}

export interface ParselyClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  clientVersion?: string;
}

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
    this.baseUrl = (options.baseUrl ?? DEFAULT_PARSELY_API_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clientVersion = options.clientVersion ?? '2.4.0';
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'X-Parsely-Client': 'cli',
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  private async mcpRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    const id = ++this.rpcId;
    const response = await this.fetchImpl(`${this.baseUrl}/mcp`, {
      method: 'POST',
      headers: this.authHeaders({
        Accept: 'application/json, text/event-stream',
      }),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
      signal,
    });

    const body = (await response.json().catch(() => null)) as
      | (JsonRpcResponse & { error?: string | { code?: number; message?: string } })
      | null;

    if (!response.ok) {
      const errorMessage = typeof body?.error === 'string'
        ? body.error
        : body?.error?.message ?? `Parsely MCP request failed (HTTP ${response.status})`;
      throw new ParselyApiError(errorMessage, response.status, typeof body?.error === 'string' ? body.error : undefined);
    }

    if (!body || typeof body !== 'object') {
      throw new ParselyApiError('Invalid response from Parsely MCP server.', response.status);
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
        const parsed = JSON.parse(firstText) as Record<string, unknown>;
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

  async resolveFolderId(folderNameOrId: string, signal?: AbortSignal): Promise<string> {
    const trimmed = folderNameOrId.trim();
    const { folders } = await this.listFolders({ limit: 50 }, signal);
    const byId = folders.find((folder) => folder.folderId === trimmed);
    if (byId) return byId.folderId;

    const lower = trimmed.toLowerCase();
    const byName = folders.find((folder) => folder.name.trim().toLowerCase() === lower);
    if (byName) return byName.folderId;

    throw new ParselyApiError(
      `Folder "${trimmed}" not found in your Parsely cookbook.`,
      404,
      'invalid_folder',
    );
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
    return await this.callMcpTool('parsely_update_recipe', { recipeId, ...patch }, signal);
  }

  async parseUrl(
    url: string,
    options: { save?: boolean; folderId?: string; signal?: AbortSignal } = {},
  ): Promise<CloudParseResult> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/parse`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify({
        url,
        returnData: true,
        autoSave: Boolean(options.save),
        ...(options.folderId ? { folderId: options.folderId } : {}),
      }),
      signal: options.signal,
    });

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || !body || body.success !== true) {
      const message = typeof body?.error === 'string'
        ? body.error
        : `Parsely cloud parse failed (HTTP ${response.status})`;
      throw new ParselyApiError(message, response.status);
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
    const response = await this.fetchImpl(`${this.baseUrl}/api/parse/multimodal`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify({
        kind: payload.kind,
        mimeType: payload.mimeType,
        content: payload.content,
        ...(payload.filename ? { filename: payload.filename } : {}),
        save: Boolean(options.save),
        ...(options.folderId ? { folderId: options.folderId } : {}),
      }),
      signal: options.signal,
    });

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || !body || body.success !== true || !body.recipe || typeof body.recipe !== 'object') {
      const message = typeof body?.error === 'string'
        ? body.error
        : `Parsely multimodal parse failed (HTTP ${response.status})`;
      throw new ParselyApiError(message, response.status);
    }

    return {
      recipe: body.recipe as EphemeralRecipePayload,
      saved: body.saved === true,
      recipeId: typeof body.recipeId === 'string' ? body.recipeId : undefined,
      folderId: typeof body.folderId === 'string' ? body.folderId : null,
      isPrivate: true,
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
