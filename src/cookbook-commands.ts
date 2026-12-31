import fs from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type {
  CookbookFolderSummary, CookbookRecipeDetail, EditRecipeInput, ParselyClient,
} from './services/parsely-client.js';
import { plain } from './services/recipe-format.js';
import { cookbookRecipeJson, type RecipeJson } from './services/recipe-json.js';
import { RECIPE_FIELD_FLAGS, type CookbookCommand } from './utils/cli-args.js';
import { CliError, EXIT_CODES, recipeChanged } from './utils/errors.js';
import { MAX_LOCAL_TEXT_BYTES, readStreamToBuffer, resolveUserPath } from './utils/input.js';

export interface CookbookCommandIo {
  stdout: Writable;
  stderr: Writable;
  stdin: Readable;
  stdinIsTTY: boolean;
  cwd: string;
}

// Shapes only. Length and count limits belong to the server, which reports them.
const text = z.string().nullish();
const number = z.number().nullish();
/** A line on its own, or in the form that `get --json` prints. */
const rows = z.array(z.union([z.string(), z.looseObject({ text: z.string(), section: text })]));
type Row = z.infer<typeof rows>[number];

const unused = (fields: Array<keyof RecipeJson | 'changed'>) => (
  Object.fromEntries(fields.map((field) => [field, z.unknown().optional()])) as Record<string, z.ZodOptional<z.ZodUnknown>>
);
/** About the saved copy and not about the recipe, so these are read past. */
const ABOUT_THE_COPY = unused([
  'revision', 'saved', 'isPrivate', 'truncated', 'warnings', 'changed', 'createdAt', 'updatedAt', 'selectedServings',
  'rating', 'reviewCount',
]);
/** What neither `edit` nor `create` can set. */
const FIXED = unused([
  'isFavorite', 'isPinned', 'sourceUrl', 'imageUrl', 'yieldText', 'yieldQuantity', 'yieldUnit', 'difficulty', 'nutrition', 'video',
]);
const NOT_EDITED = {
  ...FIXED, ...unused(['recipeId', 'prepTimeMinutes', 'cookTimeMinutes', 'totalTimeMinutes', 'tags', 'folderId']),
};
const NOT_CREATED = { ...FIXED, ...unused(['notes', 'personalNotes']) };

const editInputSchema = z.strictObject({
  ...ABOUT_THE_COPY,
  ...NOT_EDITED,
  title: z.string().optional(),
  description: text,
  notes: text,
  personalNotes: text,
  servings: number,
  ingredients: rows.optional(),
  instructions: rows.optional(),
  revision: text,
});

const createInputSchema = z.strictObject({
  ...ABOUT_THE_COPY,
  ...NOT_CREATED,
  recipeId: z.unknown().optional(),
  title: z.string(),
  description: text,
  servings: number,
  prepTimeMinutes: number,
  cookTimeMinutes: number,
  totalTimeMinutes: number,
  ingredients: rows,
  instructions: rows,
  tags: z.array(z.string()).optional(),
  sourceNotes: text,
  folderId: text,
});

/** Recipe fields from `--input` JSON, with command-line flags on top. */
async function readFields<T>(
  schema: z.ZodType<T>,
  { input, fields }: { input?: string; fields: Record<string, unknown> },
  io: CookbookCommandIo,
): Promise<T> {
  let fromInput: unknown = {};
  if (input !== undefined) {
    let json: string;
    try {
      json = input === '-'
        ? (await readStreamToBuffer(io.stdin, MAX_LOCAL_TEXT_BYTES)).toString('utf8')
        : fs.readFileSync(resolveUserPath(input, io.cwd), 'utf8');
    } catch (error) {
      throw new CliError(`Could not read --input ${input}: ${(error as Error).message}`, EXIT_CODES.usage);
    }
    try {
      // Some programs start a file with an invisible mark.
      fromInput = JSON.parse(json.replace(/^\uFEFF/, ''));
    } catch {
      throw new CliError('--input is not valid JSON.', EXIT_CODES.usage);
    }
    if (!fromInput || typeof fromInput !== 'object' || Array.isArray(fromInput)) {
      throw new CliError('--input must be a JSON object of recipe fields.', EXIT_CODES.usage);
    }
  }

  const result = schema.safeParse({ ...(fromInput as object), ...fields }, {
    error: (issue) => (issue.code === 'invalid_type' && issue.input === undefined ? 'is required' : undefined),
  });
  if (!result.success) {
    const flags = Object.entries(RECIPE_FIELD_FLAGS);
    const nameOf = (field: string) => (
      (input === undefined && flags.find(([, flag]) => flag.field === field)?.[0]) || field
    );
    const problems = result.error.issues.map((issue) => [nameOf(issue.path.join('.')), issue.message].filter(Boolean).join(' '));
    throw new CliError(`Invalid recipe fields: ${problems.join('; ')}.`, EXIT_CODES.usage);
  }
  return result.data;
}

const lineText = (row: Row) => (typeof row === 'string' ? row : row.text);
const LISTS = ['ingredients', 'instructions'] as const;

/** The lists in which a line lost its section, because Parsely takes lines without one. */
function listsWithLostSections(input: { [list in typeof LISTS[number]]?: Row[] }, result: RecipeJson): string[] {
  return LISTS.filter((list) => {
    const saved = result[list];
    const hasSections = saved.some(({ section }) => section);
    return input[list]?.some((row, index) => {
      const section = saved[index]?.section;
      return typeof row === 'string' ? hasSections && !section : row.section && row.section !== section;
    });
  });
}

type EditInput = z.infer<typeof editInputSchema>;

/** These have their own commands, which leave the revision as it is. */
const ORGANIZED = ['folderId', 'isFavorite', 'isPinned'];

/** What `input` changes in this recipe. An input that was printed by `get --json` mostly repeats it. */
function findChanges(input: EditInput, current: RecipeJson): { changes: EditRecipeInput; warnings: string[] } {
  const changes: EditRecipeInput = {};
  for (const field of ['title', 'description', 'notes', 'personalNotes'] as const) {
    if (input[field] !== undefined && (input[field] || null) !== current[field]) changes[field] = input[field] ?? '';
  }
  if (input.servings && input.servings !== current.servings) changes.servings = input.servings;
  for (const list of LISTS) {
    const lines = input[list]?.map(lineText);
    if (lines && !isDeepStrictEqual(lines, current[list].map(({ text: line }) => line))) changes[list] = lines;
  }

  const fixed = Object.entries(input)
    .filter(([field, value]) => Object.hasOwn(NOT_EDITED, field) && !isDeepStrictEqual(value, current[field as keyof RecipeJson]))
    .map(([field]) => field);
  if (input.servings === null && current.servings !== null) fixed.push('servings');
  const hasChanges = Object.keys(changes).length > 0;
  if (input.revision && input.revision !== current.revision && (hasChanges || fixed.length > 0)) {
    throw recipeChanged(current.recipeId!);
  }
  if (fixed.length === 0) return { changes, warnings: [] };
  // It was probably moved or marked after `get`, and the rest of the edit is still right.
  if (hasChanges && fixed.every((field) => ORGANIZED.includes(field))) {
    return {
      changes,
      warnings: [`The recipe has another ${fixed.join(', ')} than --input. That stays as it is: use \`move\`, \`favorite\` or \`pin\` to change it.`],
    };
  }
  throw new CliError(
    `\`parsely edit\` cannot change ${fixed.join(', ')} this way. Nothing was changed. `
    + 'For folders, favorites and pins there are `move`, `favorite` and `pin`.',
    EXIT_CODES.usage,
  );
}

function requireConfirmable({ yes, json }: { yes: boolean; json: boolean }, io: CookbookCommandIo): void {
  if (!yes && (json || !io.stdinIsTTY)) {
    throw new CliError('This cannot be undone. Add --yes to confirm.', EXIT_CODES.usage);
  }
}

async function confirm(question: string, io: CookbookCommandIo): Promise<void> {
  const prompt = createInterface({ input: io.stdin, output: io.stderr });
  // Ctrl+C and Ctrl+D close the prompt, which counts as "no".
  const answer = await new Promise<string>((resolve) => {
    prompt.once('close', () => resolve(''));
    prompt.question(`${question} [y/N] `, resolve);
  });
  prompt.close();
  if (!/^y(es)?$/i.test(answer.trim())) {
    throw new CliError('Cancelled. Nothing was changed.', EXIT_CODES.error);
  }
}

/** Names come from recipes and folders, so keep them on one line. */
function quoted(name: string): string {
  return `"${name.replace(/\s+/g, ' ').trim()}"`;
}

function folderJson({ folderId, name, createdAt }: CookbookFolderSummary) {
  return { folderId, name, createdAt: new Date(createdAt).toISOString() };
}

export async function runCookbookCommand(
  command: CookbookCommand,
  client: ParselyClient,
  io: CookbookCommandIo,
): Promise<void> {
  const print = (json: unknown, message: string, warnings: string[] = []) => {
    io.stdout.write(`${command.json ? JSON.stringify(json, null, 2) : message}\n`);
    for (const warning of warnings) io.stderr.write(`${warning}\n`);
  };
  /** Changes how a recipe is organized. */
  const organize = async (recipeId: string, patch: Parameters<ParselyClient['updateRecipe']>[1], done: string, already: string) => {
    const { folderId, isFavorite, isPinned, changed } = await client.updateRecipe(recipeId, patch);
    print({ recipeId, folderId, isFavorite, isPinned, changed }, changed ? done : already);
  };

  switch (command.kind) {
    case 'edit': {
      const { recipeId } = command;
      const input = await readFields(editInputSchema, command, io);
      // What a link or a file gives has no revision, and does not know the personal notes of the saved copy.
      if (input.revision === null) {
        throw new CliError(
          `The "revision" in --input is null, so this is not the saved recipe. Run \`parsely get ${recipeId} --json\` and change that.`,
          EXIT_CODES.usage,
        );
      }
      let before: CookbookRecipeDetail | undefined;
      let changes: EditRecipeInput;
      const warnings: string[] = [];
      if (command.input === undefined) {
        // Options hold only what they change, so there is nothing to compare.
        changes = command.fields;
      } else {
        before = (await client.getRecipe(recipeId)).recipe;
        const found = findChanges(input, cookbookRecipeJson(before));
        changes = found.changes;
        warnings.push(...found.warnings);
      }
      const { revision, ...edits } = { ...changes, revision: input.revision };
      const isEmpty = Object.keys(edits).length === 0;
      if (isEmpty && !before) {
        throw new CliError('Nothing to change. Pass a field such as --title, or --input <file>.', EXIT_CODES.usage);
      }
      if ((edits.ingredients || edits.instructions) && !revision) {
        throw new CliError(
          'Replacing ingredients or steps needs the recipe\'s current revision. '
          + `Run \`parsely get ${recipeId} --json\` and pass its "revision" with --revision.`,
          EXIT_CODES.usage,
        );
      }
      const { recipe, changed } = isEmpty
        ? { recipe: before!, changed: false }
        : await client.editRecipe(recipeId, { ...edits, expectedRevision: revision });
      const lost = listsWithLostSections(input, cookbookRecipeJson(recipe));
      if (lost.length > 0) {
        warnings.push(`Some ${lost.join(' and ')} are now outside a section. Parsely keeps it only for lines that stay the same.`);
      }
      print(
        { ...cookbookRecipeJson(recipe, { warnings }), changed },
        `${changed ? 'Updated' : 'No changes to'} ${quoted(recipe.title)} (${recipe.recipeId}).`,
        warnings,
      );
      return;
    }

    case 'create': {
      const input = await readFields(createInputSchema, command, io);
      const leftOut = Object.entries(input)
        .filter(([field, value]) => Object.hasOwn(NOT_CREATED, field) && value)
        .map(([field]) => field);
      const { recipe } = await client.createRecipe({
        title: input.title,
        description: input.description ?? undefined,
        servings: input.servings ?? undefined,
        prepTimeMinutes: input.prepTimeMinutes ?? undefined,
        cookTimeMinutes: input.cookTimeMinutes ?? undefined,
        totalTimeMinutes: input.totalTimeMinutes ?? undefined,
        ingredients: input.ingredients.map(lineText),
        instructions: input.instructions.map(lineText),
        tags: input.tags,
        sourceNotes: input.sourceNotes ?? undefined,
        folderId: command.folder ? await client.resolveFolderId(command.folder) : input.folderId ?? undefined,
      });
      if (listsWithLostSections(input, cookbookRecipeJson(recipe)).length > 0) leftOut.push('sections');
      const warnings = leftOut.length === 0 ? [] : [`\`parsely create\` cannot set these, so they were left out: ${leftOut.join(', ')}.`];
      print(
        cookbookRecipeJson(recipe, { isPrivate: true, warnings }),
        `Created ${quoted(recipe.title)} privately in your cookbook (${recipe.recipeId}).`,
        warnings,
      );
      return;
    }

    case 'favorite': {
      const { recipeId, on } = command;
      await organize(
        recipeId, { isFavorite: on },
        `${recipeId} is ${on ? 'now' : 'no longer'} a favorite.`, `${recipeId} was ${on ? 'already' : 'not'} a favorite.`,
      );
      return;
    }

    case 'pin': {
      const { recipeId, on } = command;
      await organize(
        recipeId, { isPinned: on },
        `${recipeId} is ${on ? 'now' : 'no longer'} pinned.`, `${recipeId} was ${on ? 'already' : 'not'} pinned.`,
      );
      return;
    }

    case 'move': {
      const folder = command.folder === null ? null : await client.resolveFolder(command.folder);
      const place = folder ? quoted(folder.name) : 'All Recipes';
      await organize(command.recipeId, { folderId: folder?.folderId ?? null }, `Moved to ${place}.`, `Already in ${place}.`);
      return;
    }

    case 'remove': {
      requireConfirmable(command, io);
      if (!command.yes) {
        const { recipe } = await client.getRecipe(command.recipeId);
        await confirm(`Remove ${quoted(recipe.title)} from your cookbook? This cannot be undone.`, io);
      }
      const result = await client.removeRecipe(command.recipeId);
      print({ recipeId: result.recipeId, title: result.title, removed: true }, `Removed ${quoted(result.title)} from your cookbook.`);
      return;
    }

    case 'folders': {
      const folders = await client.listAllFolders();
      print(
        { folders: folders.map(folderJson) },
        folders.map((folder) => `- **${plain(folder.name.replace(/\s+/g, ' '))}** — \`${folder.folderId}\``).join('\n')
          || 'No folders found.',
      );
      return;
    }

    case 'folder-create': {
      const result = await client.createFolder(command.name);
      const { name, folderId } = result.folder;
      print({ folder: folderJson(result.folder), created: result.created }, result.created
        ? `Created folder ${quoted(name)} (${folderId}).`
        : `Folder ${quoted(name)} already exists (${folderId}).`);
      return;
    }

    case 'folder-rename': {
      const folder = await client.resolveFolder(command.folder);
      const result = await client.renameFolder(folder.folderId, command.name);
      print({ folder: folderJson(result.folder), changed: result.changed }, result.changed
        ? `Renamed ${quoted(folder.name)} to ${quoted(result.folder.name)}.`
        : `The folder is already named ${quoted(result.folder.name)}.`);
      return;
    }

    case 'folder-delete': {
      requireConfirmable(command, io);
      const folder = await client.resolveFolder(command.folder);
      if (!command.yes) {
        await confirm(`Delete folder ${quoted(folder.name)}? This cannot be undone. Its recipes stay in your cookbook.`, io);
      }
      const result = await client.deleteFolder(folder.folderId);
      print({ folderId: result.folderId, name: result.name, deleted: true }, `Deleted folder ${quoted(result.name)}. Its recipes are now in All Recipes.`);
    }
  }
}
