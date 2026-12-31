import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';
import { readRecipeData, readRecipeNotes, readRecipePage, type ReadRecipe } from './read-recipe-page.js';

/**
 * A small in-memory Parsely cookbook behind the real MCP tool input schemas and
 * the two endpoints that read links and files. It keeps state, limits read-only
 * keys, and words errors the way the real one does, so tests can check what a
 * command changed.
 */

const id = z.string().min(1).max(256);
const folderName = z.string().min(1).max(100);
const lines = (maxLength: number) => z.array(z.string().trim().min(1).max(maxLength));
const servings = z.number().min(0.1).max(10_000);
const minutes = z.number().int().min(0).max(43_200);

const READ_TOOLS = {
  parsely_connection_status: z.strictObject({}),
  parsely_list_recipes: z.strictObject({
    limit: z.number().int().min(1).max(20).optional(),
    cursor: z.string().min(1).max(1024).optional(),
    folderId: id.optional(),
    favoritesOnly: z.boolean().optional(),
    pinnedOnly: z.boolean().optional(),
  }),
  parsely_search_recipes: z.strictObject({
    query: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  parsely_get_recipe: z.strictObject({ recipeId: id }),
  parsely_list_folders: z.strictObject({
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(1024).optional(),
  }),
};

const WRITE_TOOLS = {
  parsely_create_recipe: z.strictObject({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().max(5000).optional(),
    servings: servings.optional(),
    prepTimeMinutes: minutes.optional(),
    cookTimeMinutes: minutes.optional(),
    totalTimeMinutes: minutes.optional(),
    ingredients: lines(500).min(1).max(200),
    instructions: lines(2000).min(1).max(100),
    tags: lines(60).max(25).optional(),
    sourceNotes: z.string().trim().max(2000).optional(),
    folderId: id.optional(),
  }),
  parsely_edit_recipe: z.strictObject({
    recipeId: id,
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(5000).optional(),
    notes: z.string().max(5000).optional(),
    personalNotes: z.string().max(5000).optional(),
    servings: servings.optional(),
    ingredients: lines(500).max(200).optional(),
    instructions: lines(2000).max(100).optional(),
    resetToOriginal: z.boolean().optional(),
    expectedRevision: z.string().min(1).max(64).optional(),
  }).refine(
    ({ recipeId: _id, expectedRevision: _revision, resetToOriginal, ...edits }) =>
      resetToOriginal === true || Object.values(edits).some((value) => value !== undefined),
    { message: 'At least one edit is required' },
  ),
  parsely_update_recipe: z.strictObject({
    recipeId: id,
    isFavorite: z.boolean().optional(),
    isPinned: z.boolean().optional(),
    folderId: id.nullable().optional(),
    selectedServings: servings.nullable().optional(),
    checkedIngredientIds: z.array(z.string().min(1).max(64)).max(200).optional(),
    checkedInstructionIds: z.array(z.string().min(1).max(64)).max(100).optional(),
    cookModeStepIndex: z.number().int().min(0).max(1000).nullable().optional(),
  }).refine(
    ({ recipeId: _id, ...updates }) => Object.values(updates).some((value) => value !== undefined),
    { message: 'At least one update field is required' },
  ),
  parsely_remove_recipe: z.strictObject({ recipeId: id }),
  parsely_create_folder: z.strictObject({ name: folderName }),
  parsely_rename_folder: z.strictObject({ folderId: id, name: folderName }),
  parsely_delete_folder: z.strictObject({ folderId: id }),
};

export const TOOL_INPUT_SCHEMAS = { ...READ_TOOLS, ...WRITE_TOOLS };
type ToolName = keyof typeof TOOL_INPUT_SCHEMAS;

export interface StoredRecipe {
  recipeId: string;
  title: string;
  description: string | null;
  notes: string | null;
  personalNotes: string | null;
  servings: number | null;
  prepTimeMinutes: number | null;
  cookTimeMinutes: number | null;
  totalTimeMinutes: number | null;
  ingredients: string[];
  instructions: string[];
  tags: string[];
  /** Sections and ticks, by the text of the line. An edited line loses them, as on the real server. */
  marks?: Record<string, { section?: string; checked?: boolean }>;
  isFavorite: boolean;
  isPinned: boolean;
  folderId: string | null;
  sourceUrl: string | null;
  imageUrl: string | null;
  isPrivate: boolean;
  version: number;
}

type Answer = [status: number, body: object, headers?: Record<string, string>];
type ParseRequest = Record<string, unknown>;

class ToolFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const invalid = () => new ToolFailure('invalid_request', 'The cookbook tool input is invalid.');
const missing = () => new ToolFailure('not_found', 'The requested cookbook resource was not found.');

export async function startFakeMcpServer(options: {
  apiKey: string;
  access?: 'cookbook-read' | 'cookbook-read-write';
  /** When the key ends, in milliseconds. */
  expiresAt?: number;
  /** Tools this server version does not have yet. */
  without?: ToolName[];
  /** Runs before each answer. It can wait, or return an HTTP status to fail with. */
  before?: (tool: string) => Promise<number | void>;
  /** Answers a request to read a link or a file instead of this server. Files have no URL. */
  parse?: (url: string, request: ParseRequest) => Answer | undefined | Promise<Answer | undefined>;
  /** Web pages this server can fetch, by URL. */
  pages?: Record<string, string>;
  /** How many recipes can be read before the limit is reached. */
  allowance?: number;
}) {
  const access = options.access ?? 'cookbook-read-write';
  const recipes = new Map<string, StoredRecipe>();
  const folders = new Map<string, string>();
  const calls: string[] = [];
  const parses: Array<{ path: string; request: ParseRequest }> = [];
  /** Copies saved from a link or a file, so the same one is updated instead of saved twice. */
  const copies = new Map<string, string>();
  let allowance = options.allowance ?? Infinity;
  let nextId = 1;

  const revision = (recipe: StoredRecipe) => `rev-${recipe.recipeId}-${recipe.version}`;
  const findRecipe = (recipeId: string) => {
    if (!recipeId.startsWith('rec_')) throw invalid();
    const recipe = recipes.get(recipeId);
    if (!recipe) throw missing();
    return recipe;
  };
  const findFolder = (folderId: string) => {
    const name = folders.get(folderId);
    if (name === undefined) throw missing();
    return { folderId, name, createdAt: 1 };
  };
  const checkedFolderName = (raw: string) => {
    const name = raw.normalize('NFKC').trim();
    if (!name || name === 'All Recipes' || name === 'Saved' || /\p{C}/u.test(name)) throw invalid();
    return name;
  };
  const detail = ({ version: _version, isPrivate: _isPrivate, ingredients, instructions, marks = {}, ...recipe }: StoredRecipe) => ({
    ...recipe,
    selectedServings: null,
    createdAt: 1,
    updatedAt: 1,
    ingredients: ingredients.map((text, index) => ({ id: `ing-${index + 1}`, text, checked: false, ...marks[text] })),
    instructions: instructions.map((text, index) => ({ id: `step-${index + 1}`, step: index + 1, text, ...marks[text] })),
    checkedInstructionIds: [],
    cookModeStepIndex: null,
    nutrition: null,
    difficulty: null,
    truncated: false,
    revision: revision(recipes.get(recipe.recipeId)!),
  });

  const summary = (recipe: StoredRecipe) => {
    const { ingredients: _ingredients, instructions: _instructions, revision: _revision, ...rest } = detail(recipe);
    return rest;
  };

  const addRecipe = (fields: Partial<StoredRecipe> & Pick<StoredRecipe, 'title'>): StoredRecipe => {
    const recipe: StoredRecipe = {
      recipeId: `rec_${nextId++}`,
      description: null,
      notes: null,
      personalNotes: null,
      servings: null,
      prepTimeMinutes: null,
      cookTimeMinutes: null,
      totalTimeMinutes: null,
      ingredients: ['1 onion'],
      instructions: ['Chop.'],
      tags: [],
      isFavorite: false,
      isPinned: false,
      folderId: null,
      sourceUrl: null,
      imageUrl: null,
      isPrivate: true,
      version: 1,
      ...fields,
    };
    recipes.set(recipe.recipeId, recipe);
    return recipe;
  };
  const addFolder = (name: string): string => {
    const folderId = `fol_${nextId++}`;
    folders.set(folderId, name);
    return folderId;
  };

  const tools: { [T in Exclude<ToolName, 'parsely_connection_status'>]: (input: z.infer<(typeof TOOL_INPUT_SCHEMAS)[T]>) => object } = {
    parsely_list_recipes: ({ limit = 20, cursor, folderId, favoritesOnly, pinnedOnly }) => {
      if (cursor !== undefined) throw invalid();
      if (Number(folderId !== undefined) + Number(favoritesOnly === true) + Number(pinnedOnly === true) > 1) throw invalid();
      const all = [...recipes.values()].reverse().filter((recipe) => (
        (folderId === undefined || recipe.folderId === folderId)
        && (!favoritesOnly || recipe.isFavorite) && (!pinnedOnly || recipe.isPinned)
      ));
      return { recipes: all.slice(0, limit).map(summary), nextCursor: null, hasMore: all.length > limit };
    },
    // Like the real one, this also looks at the ingredients.
    parsely_search_recipes: ({ query, limit = 10 }) => ({
      query,
      recipes: [...recipes.values()]
        .filter((recipe) => [recipe.title, ...recipe.ingredients].some((text) => text.toLowerCase().includes(query.toLowerCase())))
        .slice(0, limit)
        .map(summary),
    }),
    parsely_get_recipe: ({ recipeId }) => ({ recipe: detail(findRecipe(recipeId)) }),
    // Two per page, so callers that ignore `nextCursor` miss folders.
    parsely_list_folders: ({ cursor }) => {
      const start = Number(cursor ?? 0);
      const all = [...folders.keys()].map(findFolder);
      const hasMore = start + 2 < all.length;
      return { folders: all.slice(start, start + 2), nextCursor: hasMore ? String(start + 2) : null, hasMore };
    },
    // `sourceNotes` is stored, but not shown with the recipe.
    parsely_create_recipe: ({ sourceNotes: _sourceNotes, folderId, ...fields }) => {
      if (folderId !== undefined) findFolder(folderId);
      return {
        recipe: detail(addRecipe({ ...fields, folderId: folderId ?? null })),
        isPrivate: true,
      };
    },
    parsely_edit_recipe: ({ recipeId, expectedRevision, resetToOriginal, ...edits }) => {
      if ((edits.ingredients || edits.instructions || resetToOriginal) && expectedRevision === undefined) {
        throw new ToolFailure('invalid_request', 'Send expectedRevision from parsely_get_recipe when replacing ingredients or steps, or resetting.');
      }
      const recipe = findRecipe(recipeId);
      const next = { ...recipe, ...edits };
      const changed = JSON.stringify(next) !== JSON.stringify(recipe);
      if (changed && expectedRevision !== undefined && expectedRevision !== revision(recipe)) {
        throw new ToolFailure('conflict', 'The recipe changed since you last read it. Call parsely_get_recipe again and redo the edit.');
      }
      if (changed) recipes.set(recipeId, { ...next, version: recipe.version + 1 });
      return { recipe: detail(recipes.get(recipeId)!), changed };
    },
    parsely_update_recipe: ({ recipeId, ...patch }) => {
      const recipe = findRecipe(recipeId);
      const { folderId = recipe.folderId, isFavorite = recipe.isFavorite, isPinned = recipe.isPinned } = patch;
      if (folderId) findFolder(folderId);
      const changed = folderId !== recipe.folderId || isFavorite !== recipe.isFavorite || isPinned !== recipe.isPinned;
      Object.assign(recipe, { folderId, isFavorite, isPinned });
      return {
        recipeId,
        folderId,
        isFavorite,
        isPinned,
        selectedServings: null,
        checkedIngredientIds: [],
        checkedInstructionIds: [],
        cookModeStepIndex: null,
        changed,
      };
    },
    parsely_remove_recipe: ({ recipeId }) => {
      const { title } = findRecipe(recipeId);
      recipes.delete(recipeId);
      return { recipeId, title, removed: true };
    },
    parsely_create_folder: ({ name: rawName }) => {
      const name = checkedFolderName(rawName);
      const existing = [...folders].find(([, other]) => other === name)?.[0];
      return { folder: findFolder(existing ?? addFolder(name)), created: existing === undefined };
    },
    parsely_rename_folder: ({ folderId, name: rawName }) => {
      const name = checkedFolderName(rawName);
      const folder = findFolder(folderId);
      if (folder.name !== name && [...folders.values()].includes(name)) {
        throw new ToolFailure('conflict', 'Another folder already has that name.');
      }
      folders.set(folderId, name);
      return { folder: findFolder(folderId), changed: folder.name !== name };
    },
    parsely_delete_folder: ({ folderId }) => {
      const { name } = findFolder(folderId);
      folders.delete(folderId);
      for (const recipe of recipes.values()) {
        if (recipe.folderId === folderId) recipe.folderId = null;
      }
      return { folderId, name, deleted: true };
    },
  };

  const callTool = (name: string, args: unknown) => {
    const protocolError = (message: string) => ({
      content: [{ type: 'text', text: `MCP error -32602: ${message}` }],
      isError: true,
    });
    const available = access === 'cookbook-read-write' ? TOOL_INPUT_SCHEMAS : READ_TOOLS;
    if (!Object.hasOwn(available, name) || options.without?.includes(name as ToolName)) {
      return protocolError(`Tool ${name} not found`);
    }
    const input = TOOL_INPUT_SCHEMAS[name as ToolName].safeParse(args ?? {});
    if (!input.success) {
      const problems = input.error.issues.map((issue) => (
        issue.path.length > 0 ? `${issue.message} at ${issue.path.join('.')}` : issue.message
      ));
      return protocolError(`Input validation error: Invalid arguments for tool ${name}: ${problems.join('\n')}`);
    }
    calls.push(name);
    if (name === 'parsely_connection_status') {
      const status = { authenticated: true, credential: 'api_key', access, expiresAt: options.expiresAt };
      return { content: [{ type: 'text', text: 'Parsely authenticated this API key.' }], structuredContent: status };
    }
    let result: object;
    let failed = false;
    try {
      const run = tools[name as keyof typeof tools] as (value: unknown) => object;
      result = { ok: true, data: { tool: name, contentTrust: 'untrusted', ...run(input.data) } };
    } catch (error) {
      if (!(error instanceof ToolFailure)) throw error;
      failed = true;
      result = { ok: false, error: { code: error.code, message: error.message } };
    }
    return {
      ...(failed ? { isError: true } : {}),
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
    };
  };

  const saveCopy = (key: string, recipe: ReadRecipe, sourceUrl: string | null, isPrivate: boolean, folderId?: string) => {
    const existing = recipes.get(copies.get(key) ?? '');
    const fields = {
      title: recipe.title,
      description: recipe.description,
      servings: recipe.servings,
      prepTimeMinutes: recipe.prepTime || null,
      cookTimeMinutes: recipe.cookTime || null,
      totalTimeMinutes: recipe.totalTime || null,
      ingredients: recipe.ingredients.map(({ text }) => text),
      instructions: recipe.instructions.map(({ text }) => text),
      tags: recipe.tags,
      notes: recipe.notes,
      imageUrl: recipe.image,
      sourceUrl,
      isPrivate,
      folderId: folderId ?? existing?.folderId ?? null,
    };
    const saved = existing ? Object.assign(existing, fields, { version: existing.version + 1 }) : addRecipe(fields);
    copies.set(key, saved.recipeId);
    return saved;
  };

  const answerParse = (path: string, request: ParseRequest, bytes: number): Answer => {
    const isLink = path === '/api/parse';
    const { url, html, kind, content } = request as Record<string, string | undefined>;
    const folderId = request.folderId as string | undefined;
    const save = isLink ? request.autoSave !== false : request.save === true;
    if (isLink && bytes > 600_000) return [413, { error: 'Request body too large (max 586 KB)' }];
    if (isLink && Buffer.byteLength(html ?? '') > 500_000) return [400, { error: 'Invalid request data' }];
    if (!isLink && kind !== 'image' && kind !== 'pdf' && Buffer.byteLength(content ?? '') > 200 * 1024) {
      return [413, { error: 'Text input exceeds the 200 KB limit.' }];
    }
    if ((save || html !== undefined) && access !== 'cookbook-read-write') {
      return [403, { error: 'This API key is read-only. Create a read-write key to save recipes.' }];
    }
    if (allowance <= 0) {
      return [429, { error: 'Parse limit reached. Please try again later.', reset: Date.now() + 15 * 60_000 }];
    }
    allowance -= 1;
    if (folderId !== undefined && !folders.has(folderId)) return [404, { error: 'Folder not found.' }];

    if (isLink) {
      const recipe = readRecipePage(html ?? options.pages?.[url!] ?? '');
      if (!recipe) {
        return [422, { error: 'Could not extract recipe details from this page. The page may not contain a recognizable recipe.' }];
      }
      const isPrivate = html !== undefined;
      const saved = save ? saveCopy(url!, recipe, url!, isPrivate, folderId) : undefined;
      const { title, description, image, ...data } = recipe;
      return [200, {
        success: true, autoSaved: save, recipeId: saved?.recipeId ?? 'rec_public', source: 'jsonld', cached: false,
        recipe: { url, title, image, description, data: { description, ...data } },
      }];
    }

    const recipe = kind === 'html' ? readRecipePage(content!)
      : kind === 'json' ? readRecipeData(JSON.parse(content!))
        : kind === 'text' || kind === 'markdown' ? readRecipeNotes(content!) : null;
    if (!recipe) return [422, { error: 'Could not find a recipe in this input.' }];
    const saved = save ? saveCopy(`${kind}:${request.mimeType}:${content}`, recipe, null, true, folderId) : undefined;
    const { image, ...rest } = recipe;
    return [200, {
      success: true, saved: save, isPrivate: true, recipe: { id: 'file-1', ...rest, imageUrl: image },
      ...(saved ? { recipeId: saved.recipeId, folderId: saved.folderId } : {}),
    }];
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const body = Buffer.concat(chunks);
    const isParse = req.url === '/api/parse' || req.url === '/api/parse/multimodal';
    if (req.headers.authorization !== `Bearer ${options.apiKey}`) {
      return send(401, { error: isParse ? 'Invalid or expired Parsely API key.' : 'invalid_token' });
    }
    const request = JSON.parse(body.toString('utf8'));
    if (isParse) {
      parses.push({ path: req.url!, request });
      return send(...(await options.parse?.(request.url ?? '', request) ?? answerParse(req.url!, request, body.byteLength)));
    }
    const { id: rpcId, method, params } = request;
    if (req.url !== '/mcp' || method !== 'tools/call') return send(404, { error: 'not_found' });
    const failure = await options.before?.(params.name);
    if (failure) return send(failure, { error: failure === 401 ? 'invalid_token' : 'service_unavailable' });
    return send(200, { jsonrpc: '2.0', id: rpcId, result: callTool(params.name, params.arguments) });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    recipes,
    folders,
    calls,
    /** Requests to read a link or a file. */
    parses,
    addRecipe,
    addFolder,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
