import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import type { CookbookRecipeDetail, ParselyClient } from './services/parsely-client.js';
import { formatRecipeJson, fromMcpRecipeDetail } from './services/recipe-format.js';
import type { CookbookCommand } from './utils/cli-args.js';
import { CliError, EXIT_CODES } from './utils/errors.js';
import { MAX_LOCAL_TEXT_BYTES, readStreamToBuffer } from './utils/input.js';

export interface CookbookCommandIo {
  stdout: Writable;
  stderr: Writable;
  stdin: Readable;
  stdinIsTTY: boolean;
  cwd: string;
}

// Shapes only. Length and count limits belong to the server, which reports them.
const editInputSchema = z.strictObject({
  title: z.string().optional(),
  description: z.string().optional(),
  notes: z.string().optional(),
  personalNotes: z.string().optional(),
  servings: z.number().optional(),
  ingredients: z.array(z.string()).optional(),
  instructions: z.array(z.string()).optional(),
  expectedRevision: z.string().optional(),
});

const createInputSchema = z.strictObject({
  title: z.string(),
  description: z.string().optional(),
  servings: z.number().optional(),
  prepTimeMinutes: z.number().optional(),
  cookTimeMinutes: z.number().optional(),
  totalTimeMinutes: z.number().optional(),
  ingredients: z.array(z.string()),
  instructions: z.array(z.string()),
  tags: z.array(z.string()).optional(),
  sourceNotes: z.string().optional(),
  folderId: z.string().optional(),
});

export type EditRecipeInput = z.infer<typeof editInputSchema>;
export type CreateRecipeInput = z.infer<typeof createInputSchema>;

/** Recipe fields from `--input` JSON, with command-line flags on top. */
async function readFields<T>(
  schema: z.ZodType<T>,
  input: string | undefined,
  flags: Record<string, unknown>,
  io: CookbookCommandIo,
): Promise<T> {
  let fromInput: unknown = {};
  if (input !== undefined) {
    const text = input === '-'
      ? (await readStreamToBuffer(io.stdin, MAX_LOCAL_TEXT_BYTES)).toString('utf8')
      : fs.readFileSync(path.resolve(io.cwd, input), 'utf8');
    try {
      fromInput = JSON.parse(text);
    } catch {
      throw new CliError('--input is not valid JSON.', EXIT_CODES.usage);
    }
    if (!fromInput || typeof fromInput !== 'object' || Array.isArray(fromInput)) {
      throw new CliError('--input must be a JSON object of recipe fields.', EXIT_CODES.usage);
    }
  }

  const result = schema.safeParse({ ...(fromInput as object), ...flags }, {
    error: (issue) => (issue.code === 'invalid_type' && issue.input === undefined ? 'is required' : undefined),
  });
  if (!result.success) {
    const problems = result.error.issues.map((issue) => [issue.path.join('.'), issue.message].filter(Boolean).join(' '));
    throw new CliError(`Invalid recipe fields: ${problems.join('; ')}.`, EXIT_CODES.usage);
  }
  return result.data;
}

function requireConfirmable(yes: boolean, io: CookbookCommandIo): void {
  if (!yes && !io.stdinIsTTY) {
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

export async function runCookbookCommand(
  command: CookbookCommand,
  client: ParselyClient,
  io: CookbookCommandIo,
): Promise<void> {
  const print = (json: unknown, text: string) => {
    io.stdout.write(`${command.json ? JSON.stringify(json, null, 2) : text}\n`);
  };
  const printRecipe = (detail: CookbookRecipeDetail, text: string, isPrivate?: boolean) => {
    io.stdout.write(command.json ? formatRecipeJson({ ...fromMcpRecipeDetail(detail), isPrivate }) : `${text}\n`);
  };

  switch (command.kind) {
    case 'edit': {
      const fields = await readFields(editInputSchema, command.input, command.fields, io);
      const { expectedRevision, ...changes } = fields;
      if (Object.values(changes).every((value) => value === undefined)) {
        throw new CliError('Nothing to change. Pass a field such as --title, or --input <file>.', EXIT_CODES.usage);
      }
      if ((changes.ingredients || changes.instructions) && !expectedRevision) {
        throw new CliError(
          'Replacing ingredients or steps needs the recipe\'s current revision. '
          + `Run \`parsely get ${command.recipeId} --json\` and pass its "revision" with --revision.`,
          EXIT_CODES.usage,
        );
      }
      const { recipe, changed } = await client.editRecipe(command.recipeId, fields);
      printRecipe(recipe, `${changed ? 'Updated' : 'No changes to'} ${quoted(recipe.title)} (${recipe.recipeId}).`);
      return;
    }

    case 'create': {
      const fields = await readFields(createInputSchema, command.input, command.fields, io);
      if (command.folder) fields.folderId = await client.resolveFolderId(command.folder);
      const { recipe } = await client.createRecipe(fields);
      printRecipe(recipe, `Created ${quoted(recipe.title)} privately in your cookbook (${recipe.recipeId}).`, true);
      return;
    }

    case 'move': {
      const folder = command.folder === null ? null : await client.resolveFolder(command.folder);
      const result = await client.updateRecipe(command.recipeId, { folderId: folder?.folderId ?? null });
      print(result, `${result.changed ? 'Moved to' : 'Already in'} ${folder ? quoted(folder.name) : 'All Recipes'}.`);
      return;
    }

    case 'remove': {
      requireConfirmable(command.yes, io);
      if (!command.yes) {
        const { recipe } = await client.getRecipe(command.recipeId);
        await confirm(`Remove ${quoted(recipe.title)} from your cookbook? This cannot be undone.`, io);
      }
      const result = await client.removeRecipe(command.recipeId);
      print(result, `Removed ${quoted(result.title)} from your cookbook.`);
      return;
    }

    case 'folders': {
      const folders = await client.listAllFolders();
      print(
        { folders },
        folders.map((folder) => `- **${folder.name.replace(/\s+/g, ' ')}** — \`${folder.folderId}\``).join('\n')
          || 'No folders found.',
      );
      return;
    }

    case 'folder-create': {
      const result = await client.createFolder(command.name);
      const { name, folderId } = result.folder;
      print(result, result.created
        ? `Created folder ${quoted(name)} (${folderId}).`
        : `Folder ${quoted(name)} already exists (${folderId}).`);
      return;
    }

    case 'folder-rename': {
      const folder = await client.resolveFolder(command.folder);
      const result = await client.renameFolder(folder.folderId, command.name);
      print(result, result.changed
        ? `Renamed ${quoted(folder.name)} to ${quoted(result.folder.name)}.`
        : `The folder is already named ${quoted(result.folder.name)}.`);
      return;
    }

    case 'folder-delete': {
      requireConfirmable(command.yes, io);
      const folder = await client.resolveFolder(command.folder);
      if (!command.yes) {
        await confirm(`Delete folder ${quoted(folder.name)}? This cannot be undone. Its recipes stay in your cookbook.`, io);
      }
      const result = await client.deleteFolder(folder.folderId);
      print(result, `Deleted folder ${quoted(result.name)}. Its recipes are now in All Recipes.`);
    }
  }
}
