import { CliError, EXIT_CODES } from './errors.js';

/** Commands that change or organize the signed-in user's cookbook. */
export type CookbookCommand = { json: boolean; apiUrl?: string } & (
  | { kind: 'edit'; recipeId: string; fields: Record<string, unknown>; input?: string }
  | { kind: 'create'; fields: Record<string, unknown>; input?: string; folder?: string }
  /** A null folder means All Recipes. */
  | { kind: 'move'; recipeId: string; folder: string | null }
  | { kind: 'remove'; recipeId: string; yes: boolean }
  | { kind: 'folders' }
  | { kind: 'folder-create'; name: string }
  | { kind: 'folder-rename'; folder: string; name: string }
  | { kind: 'folder-delete'; folder: string; yes: boolean }
);

export type CliCommand =
  | CookbookCommand
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'login'; apiUrl?: string }
  | { kind: 'logout' }
  | { kind: 'status'; json: boolean; apiUrl?: string }
  | {
      kind: 'list';
      limit?: number;
      cursor?: string;
      folder?: string;
      favorites: boolean;
      pinned: boolean;
      json: boolean;
      markdown: boolean;
      output?: string;
      apiUrl?: string;
    }
  | {
      kind: 'search';
      query: string;
      limit?: number;
      json: boolean;
      markdown: boolean;
      output?: string;
      apiUrl?: string;
    }
  | {
      kind: 'get';
      recipeId: string;
      json: boolean;
      markdown: boolean;
      output?: string;
      apiUrl?: string;
    }
  | {
      kind: 'parse';
      input?: string;
      save: boolean;
      folder?: string;
      json: boolean;
      markdown: boolean;
      output?: string;
      apiUrl?: string;
    };

const MAX_LIMIT = 20;

function parseLimit(value: string | undefined): number {
  const limit = /^\d+$/.test(value ?? '') ? Number(value) : 0;
  if (limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`Invalid value for --limit. Expected a number from 1 to ${MAX_LIMIT}.`);
  }
  return limit;
}

/** Flags for `edit` and `create`, named after the recipe fields they set. */
const RECIPE_FIELD_FLAGS: Record<string, { field: string; type: 'text' | 'number' | 'list' }> = {
  '--title': { field: 'title', type: 'text' },
  '--description': { field: 'description', type: 'text' },
  '--notes': { field: 'notes', type: 'text' },
  '--personal-notes': { field: 'personalNotes', type: 'text' },
  '--source-notes': { field: 'sourceNotes', type: 'text' },
  '--revision': { field: 'expectedRevision', type: 'text' },
  '--servings': { field: 'servings', type: 'number' },
  '--prep-time': { field: 'prepTimeMinutes', type: 'number' },
  '--cook-time': { field: 'cookTimeMinutes', type: 'number' },
  '--total-time': { field: 'totalTimeMinutes', type: 'number' },
  '--ingredient': { field: 'ingredients', type: 'list' },
  '--step': { field: 'instructions', type: 'list' },
  '--tag': { field: 'tags', type: 'list' },
};

function setRecipeField(fields: Record<string, unknown>, flag: string, value: string | undefined): void {
  const { field, type } = RECIPE_FIELD_FLAGS[flag]!;
  if (value === undefined) throw new Error(`Missing value after ${flag}.`);
  if (type === 'text') {
    fields[field] = value;
  } else if (type === 'list') {
    fields[field] = [...((fields[field] as string[] | undefined) ?? []), value];
  } else {
    if (!value.trim() || !Number.isFinite(Number(value))) {
      throw new Error(`Invalid value for ${flag}. Expected a number.`);
    }
    fields[field] = Number(value);
  }
}

/** Options each command uses, besides --json, --api-url, and the recipe fields. */
const COMMAND_OPTIONS: Record<string, string[]> = {
  login: [],
  logout: [],
  status: [],
  list: ['--limit', '--cursor', '--folder', '--favorites', '--pinned', '--markdown', '--output'],
  search: ['--limit', '--markdown', '--output'],
  get: ['--markdown', '--output'],
  create: ['--input', '--folder'],
  edit: ['--input'],
  move: ['--folder', '--no-folder'],
  remove: ['--yes'],
  folders: ['--yes'],
};
const PARSE_OPTIONS = ['--save', '--folder', '--markdown', '--output'];

const FOLDERS_USAGE = 'Usage: parsely folders [create <name> | rename <folder> <new name> | delete <folder>]. '
  + 'Quote names that contain spaces.';

function parseCookbookCommand(
  name: string | undefined,
  args: string[],
  options: {
    fields: Record<string, unknown>;
    input?: string;
    folder?: string;
    noFolder: boolean;
    yes: boolean;
    json: boolean;
    apiUrl?: string;
  },
): CookbookCommand | null {
  const { fields, input, folder, noFolder, yes, json, apiUrl } = options;
  const common = { json, apiUrl };
  const expect = (count: number, usage: string) => {
    if (args.length !== count || args.some((arg) => !arg.trim())) throw new Error(usage);
  };

  if (name === 'edit') {
    expect(1, 'Usage: parsely edit <recipeId> [--title <text>] [--input <file|->] ...');
    return { kind: 'edit', recipeId: args[0]!, fields, input, ...common };
  }
  if (name === 'create') {
    expect(0, 'Usage: parsely create --title <text> --ingredient <line> --step <line>, or --input <file|->');
    return { kind: 'create', fields, input, folder, ...common };
  }
  if (name === 'move') {
    const usage = 'Usage: parsely move <recipeId> --folder <name|id>, or --no-folder for All Recipes';
    expect(1, usage);
    if (Boolean(folder) === noFolder) throw new Error(usage);
    return { kind: 'move', recipeId: args[0]!, folder: folder || null, ...common };
  }
  if (name === 'remove') {
    expect(1, 'Usage: parsely remove <recipeId> [--yes]');
    return { kind: 'remove', recipeId: args[0]!, yes, ...common };
  }
  if (name === 'folders') {
    const action = args.shift();
    if (action === undefined) return { kind: 'folders', ...common };
    if (action === 'create') {
      expect(1, FOLDERS_USAGE);
      return { kind: 'folder-create', name: args[0]!, ...common };
    }
    if (action === 'rename') {
      expect(2, FOLDERS_USAGE);
      return { kind: 'folder-rename', folder: args[0]!, name: args[1]!, ...common };
    }
    if (action === 'delete') {
      expect(1, FOLDERS_USAGE);
      return { kind: 'folder-delete', folder: args[0]!, yes, ...common };
    }
    throw new Error(FOLDERS_USAGE);
  }
  return null;
}

/** Read the command line. Every mistake in it is a usage error. */
export function parseCliArgs(argv: string[]): CliCommand {
  try {
    return parseArgs(argv);
  } catch (error) {
    throw new CliError((error as Error).message, EXIT_CODES.usage);
  }
}

function parseArgs(argv: string[]): CliCommand {
  let help = false;
  let version = false;
  let json = false;
  let markdown = false;
  let save = false;
  let favorites = false;
  let pinned = false;
  let output: string | undefined;
  let folder: string | undefined;
  let limit: number | undefined;
  let cursor: string | undefined;
  let apiUrl: string | undefined;
  let yes = false;
  let noFolder = false;
  let input: string | undefined;
  const fields: Record<string, unknown> = {};

  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    // `--folder="$UNSET"` must not quietly mean "no folder". Recipe fields may be empty.
    if (/^--(output|folder|cursor|api-url|input)=$/.test(arg)) {
      throw new Error(`Missing value after ${arg.slice(0, -1)}.`);
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      version = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--markdown' || arg === '--md') {
      markdown = true;
      continue;
    }
    if (arg === '--save' || arg === '-s') {
      save = true;
      continue;
    }
    if (arg === '--favorites') {
      favorites = true;
      continue;
    }
    if (arg === '--pinned') {
      pinned = true;
      continue;
    }
    if (arg === '--output' || arg === '-o') {
      const next = argv[++i];
      if (!next) throw new Error('Missing file path after --output.');
      output = next;
      continue;
    }
    if (arg.startsWith('--output=')) {
      output = arg.slice('--output='.length);
      continue;
    }
    if (arg === '--folder' || arg === '-f') {
      const next = argv[++i];
      if (!next) throw new Error('Missing folder name or ID after --folder.');
      folder = next;
      continue;
    }
    if (arg.startsWith('--folder=')) {
      folder = arg.slice('--folder='.length);
      continue;
    }
    if (arg === '--limit' || arg === '-l') {
      limit = parseLimit(argv[++i]);
      continue;
    }
    if (arg.startsWith('--limit=')) {
      limit = parseLimit(arg.slice('--limit='.length));
      continue;
    }
    if (arg === '--cursor') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value after --cursor.');
      cursor = next;
      continue;
    }
    if (arg.startsWith('--cursor=')) {
      cursor = arg.slice('--cursor='.length);
      continue;
    }
    if (arg === '--api-url') {
      const next = argv[++i];
      if (!next) throw new Error('Missing URL after --api-url.');
      apiUrl = next;
      continue;
    }
    if (arg.startsWith('--api-url=')) {
      apiUrl = arg.slice('--api-url='.length);
      continue;
    }
    if (arg === '--yes' || arg === '-y') {
      yes = true;
      continue;
    }
    if (arg === '--no-folder') {
      noFolder = true;
      continue;
    }
    if (arg === '--input') {
      const next = argv[++i];
      if (!next) throw new Error('Missing file path or - after --input.');
      input = next;
      continue;
    }
    if (arg.startsWith('--input=')) {
      input = arg.slice('--input='.length);
      continue;
    }
    const equals = arg.indexOf('=');
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (Object.hasOwn(RECIPE_FIELD_FLAGS, flag)) {
      setRecipeField(fields, flag, equals === -1 ? argv[++i] : arg.slice(equals + 1));
      continue;
    }
    if (arg === '-') {
      positionals.push('-');
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    positionals.push(arg);
  }

  if (help) return { kind: 'help' };
  if (version) return { kind: 'version' };

  const [first, ...rest] = positionals;

  const takesFields = first === 'edit' || first === 'create';
  if (!takesFields && (input !== undefined || Object.keys(fields).length > 0)) {
    throw new Error('Recipe fields and --input only apply to `parsely edit` and `parsely create`.');
  }
  const isCommand = first !== undefined && Object.hasOwn(COMMAND_OPTIONS, first);
  const allowed = isCommand ? COMMAND_OPTIONS[first]! : PARSE_OPTIONS;
  const given = {
    '--save': save,
    '--favorites': favorites,
    '--pinned': pinned,
    '--markdown': markdown,
    '--output': output !== undefined,
    '--folder': folder !== undefined,
    '--no-folder': noFolder,
    '--limit': limit !== undefined,
    '--cursor': cursor !== undefined,
    '--input': input !== undefined,
    '--yes': yes,
  };
  for (const [option, isGiven] of Object.entries(given)) {
    if (isGiven && !allowed.includes(option)) {
      throw new Error(`${option} does not apply to \`parsely ${isCommand ? first : '<url|file>'}\`.`);
    }
  }

  const cookbookCommand = parseCookbookCommand(first, rest, { fields, input, folder, noFolder, yes, json, apiUrl });
  if (cookbookCommand) return cookbookCommand;

  if (first === 'login') {
    if (rest.length > 0) {
      throw new Error(
        'Do not pass the API key as an argument: it would be saved in your shell history and visible to other processes. '
        + 'Run `parsely login` and paste it, or pipe it in on stdin.',
      );
    }
    return { kind: 'login', apiUrl };
  }
  if ((first === 'logout' || first === 'status' || first === 'list') && rest.length > 0) {
    throw new Error(`\`parsely ${first}\` takes options only, not other arguments.`);
  }
  if (first === 'logout') {
    return { kind: 'logout' };
  }
  if (first === 'status') {
    return { kind: 'status', json, apiUrl };
  }
  if (first === 'list') {
    return {
      kind: 'list',
      limit,
      ...(cursor ? { cursor } : {}),
      folder,
      favorites,
      pinned,
      json,
      markdown,
      output,
      apiUrl,
    };
  }
  if (first === 'search') {
    const query = rest.join(' ').trim();
    if (!query) {
      throw new Error('Missing search query. Usage: parsely search <query>');
    }
    return {
      kind: 'search',
      query,
      limit,
      json,
      markdown,
      output,
      apiUrl,
    };
  }
  if (first === 'get') {
    const recipeId = rest[0]?.trim();
    if (!recipeId) {
      throw new Error('Missing recipe ID. Usage: parsely get <recipeId>');
    }
    if (rest.length > 1) {
      throw new Error('Expected one recipe ID. Usage: parsely get <recipeId>');
    }
    return {
      kind: 'get',
      recipeId,
      json,
      markdown,
      output,
      apiUrl,
    };
  }

  if (rest.length > 0) {
    throw new Error('Expected one recipe URL or file. Quote paths that contain spaces.');
  }

  return {
    kind: 'parse',
    input: first,
    save,
    folder,
    json,
    markdown,
    output,
    apiUrl,
  };
}

export function shouldBypassInteractiveTui(
  command: CliCommand,
  options: { stdoutIsTTY: boolean; stdinIsTTY: boolean },
): boolean {
  if (command.kind !== 'get' && command.kind !== 'parse') return true;

  if (command.kind === 'get') {
    return command.json || command.markdown || Boolean(command.output) || !options.stdoutIsTTY;
  }

  // `parse` command
  return (
    command.json
    || command.markdown
    || Boolean(command.output)
    || command.save
    || !options.stdoutIsTTY
    || command.input === '-'
    || (!command.input && !options.stdinIsTTY)
  );
}
