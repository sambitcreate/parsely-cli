import { resolveApiBaseUrl } from '../services/credentials.js';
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

function parseLimit(value: string): number {
  const limit = /^\d+$/.test(value) ? Number(value) : 0;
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

function setRecipeField(fields: Record<string, unknown>, flag: string, value: string): void {
  const { field, type } = RECIPE_FIELD_FLAGS[flag]!;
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

/** Options that take a value, besides the recipe fields. An empty value is an error. */
const VALUE_OPTIONS = ['--output', '--folder', '--limit', '--cursor', '--api-url', '--input'];
const SWITCHES = ['--help', '--version', '--save', '--favorites', '--pinned', '--json', '--markdown', '--no-folder', '--yes'];
const ALIASES: Record<string, string> = {
  '-o': '--output', '-f': '--folder', '-l': '--limit', '-h': '--help', '-v': '--version', '-s': '--save',
  '--md': '--markdown', '-y': '--yes',
};

/** Options each command uses, besides the recipe fields. */
const COMMAND_OPTIONS: Record<string, string[]> = {
  login: ['--api-url'],
  logout: [],
  status: ['--json', '--api-url'],
  list: ['--limit', '--cursor', '--folder', '--favorites', '--pinned', '--json', '--markdown', '--output', '--api-url'],
  search: ['--limit', '--json', '--markdown', '--output', '--api-url'],
  get: ['--json', '--markdown', '--output', '--api-url'],
  create: ['--input', '--folder', '--json', '--api-url'],
  edit: ['--input', '--json', '--api-url'],
  move: ['--folder', '--no-folder', '--json', '--api-url'],
  remove: ['--yes', '--json', '--api-url'],
  folders: ['--json', '--api-url'],
};
const FOLDER_DELETE_OPTIONS = ['--yes', '--json', '--api-url'];
const PARSE_OPTIONS = ['--save', '--folder', '--json', '--markdown', '--output', '--api-url'];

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
  const switches = new Set<string>();
  const values: Record<string, string | undefined> = {};
  const fields: Record<string, unknown> = {};

  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const flag = Object.hasOwn(ALIASES, name) ? ALIASES[name]! : name;
    const isField = Object.hasOwn(RECIPE_FIELD_FLAGS, flag);
    if (isField || VALUE_OPTIONS.includes(flag)) {
      const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
      // In `-o --json` the path is missing. `--title=--json` says the dash is meant.
      if (value !== undefined && equals === -1 && /^(--?[a-z]|--$)/i.test(value)) {
        throw new Error(`Missing value after ${flag}. If the value starts with a dash, write ${flag}=<value>.`);
      }
      // `--folder="$UNSET"` must not quietly mean "no folder". Recipe fields may be empty.
      if (value === undefined || (!isField && !value.trim())) {
        throw new Error(`Missing value after ${flag}.`);
      }
      if (isField) setRecipeField(fields, flag, value);
      else values[flag] = value;
      continue;
    }
    if (equals === -1 && SWITCHES.includes(flag)) {
      switches.add(flag);
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option: ${arg}`);
    }

    positionals.push(arg);
  }

  // As in most tools, these win over whatever else is on the line.
  if (switches.has('--help')) return { kind: 'help' };
  if (switches.has('--version')) return { kind: 'version' };

  const {
    '--output': output, '--folder': folder, '--cursor': cursor, '--api-url': apiUrl, '--input': input,
  } = values;
  const json = switches.has('--json');
  const markdown = switches.has('--markdown');
  const yes = switches.has('--yes');
  const limit = values['--limit'] === undefined ? undefined : parseLimit(values['--limit']);
  // Fail here even if the command never contacts Parsely, such as a logged-out URL parse.
  if (apiUrl !== undefined) resolveApiBaseUrl(apiUrl, {});

  const [first, ...rest] = positionals;

  const takesFields = first === 'edit' || first === 'create';
  if (!takesFields && (input !== undefined || Object.keys(fields).length > 0)) {
    throw new Error('Recipe fields and --input only apply to `parsely edit` and `parsely create`.');
  }
  const isCommand = first !== undefined && Object.hasOwn(COMMAND_OPTIONS, first);
  let allowed = isCommand ? COMMAND_OPTIONS[first]! : PARSE_OPTIONS;
  let commandName = isCommand ? first : '<url|file>';
  if (first === 'folders' && rest[0]) {
    commandName = `folders ${rest[0]}`;
    if (rest[0] === 'delete') allowed = FOLDER_DELETE_OPTIONS;
  }
  for (const option of [...Object.keys(values), ...switches]) {
    if (!allowed.includes(option)) {
      throw new Error(`${option} does not apply to \`parsely ${commandName}\`.`);
    }
  }

  const cookbookCommand = parseCookbookCommand(first, rest, {
    fields, input, folder, noFolder: switches.has('--no-folder'), yes, json, apiUrl,
  });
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
      favorites: switches.has('--favorites'),
      pinned: switches.has('--pinned'),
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
  if (first !== undefined && !first.trim()) {
    throw new Error('The recipe URL or file is empty.');
  }

  return {
    kind: 'parse',
    input: first,
    save: switches.has('--save'),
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

  // The UI needs a keyboard as well as a screen.
  return (
    !options.stdinIsTTY
    || !options.stdoutIsTTY
    || command.json
    || command.markdown
    || Boolean(command.output)
    || (command.kind === 'parse' && (command.save || command.input === '-'))
  );
}
