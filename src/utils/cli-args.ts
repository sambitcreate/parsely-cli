import { COMMANDS, optionNames, usageLine } from '../help.js';
import { PARSELY_API_KEY_PREFIX, resolveApiBaseUrl } from '../services/credentials.js';
import { CliError, EXIT_CODES } from './errors.js';

/** Commands that change or organize the signed-in user's cookbook. */
export type CookbookCommand = { json: boolean; apiUrl?: string } & (
  | { kind: 'edit'; recipeId: string; fields: Record<string, unknown>; input?: string }
  | { kind: 'create'; fields: Record<string, unknown>; input?: string; folder?: string }
  | { kind: 'favorite' | 'pin'; recipeId: string; on: boolean }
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
  | { kind: 'help'; topic?: string }
  | { kind: 'version' }
  | { kind: 'guide' }
  | { kind: 'login'; browser: boolean; apiUrl?: string }
  | { kind: 'logout' }
  | { kind: 'status'; json: boolean; apiUrl?: string }
  | {
      kind: 'list';
      limit: number;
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
      limit: number;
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
      /** 'auto' saves when signed in, and only warns when that fails. */
      save: boolean | 'auto';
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
export const RECIPE_FIELD_FLAGS: Record<string, { field: string; type: 'text' | 'number' | 'list' }> = {
  '--title': { field: 'title', type: 'text' },
  '--description': { field: 'description', type: 'text' },
  '--notes': { field: 'notes', type: 'text' },
  '--personal-notes': { field: 'personalNotes', type: 'text' },
  '--source-notes': { field: 'sourceNotes', type: 'text' },
  '--revision': { field: 'revision', type: 'text' },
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
const SWITCHES = [
  '--save', '--no-save', '--favorites', '--pinned', '--json', '--markdown', '--no-folder', '--yes', '--off', '--no-browser',
];
const ALIASES: Record<string, string> = {
  '-o': '--output', '-f': '--folder', '-l': '--limit', '-s': '--save', '--md': '--markdown', '-y': '--yes',
};

/** What people type for a command that has another name here. */
const OTHER_NAMES: Record<string, string> = {
  ls: 'list', all: 'list', find: 'search', show: 'get', open: 'get', view: 'get', add: 'create', new: 'create',
  update: 'edit', delete: 'remove', rm: 'remove', star: 'favorite', signin: 'login', signout: 'logout', whoami: 'status',
};

function editDistance(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let i = 1; i <= from.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= to.length; j += 1) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(from[i - 1] !== to[j - 1])));
    }
    row = next;
  }
  return row[to.length]!;
}

function isCommand(word: string | undefined): word is string {
  return word !== undefined && word !== 'read' && Object.hasOwn(COMMANDS, word);
}

function unknownCommand(word: string, rest: string[]): Error {
  const link = rest.find((arg) => /^https?:\/\//i.test(arg));
  const typed = word.toLowerCase();
  const [closest] = Object.keys(COMMANDS)
    .filter(isCommand)
    .map((name) => ({ name, distance: editDistance(typed, name) }))
    .sort((a, b) => a.distance - b.distance);
  const suggestion = link ? 'To read a link, give only the link.'
    : Object.hasOwn(OTHER_NAMES, typed) ? `Did you mean \`${OTHER_NAMES[typed]}\`?`
      : closest!.distance <= 2 ? `Did you mean \`${closest!.name}\`?` : '';
  return new Error([`Unknown command \`${word}\`.`, suggestion, 'See `parsely help`.'].filter(Boolean).join(' '));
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
  if (argv.some((arg) => arg.includes(PARSELY_API_KEY_PREFIX))) {
    throw new Error(
      'Do not pass an API key as an argument: it is saved in your shell history and visible to other processes. '
      + 'Create a new key, then run `parsely login` and paste it, or pipe it in on stdin.',
    );
  }

  // As in most tools, these win over whatever else is on the line, also when that is wrong.
  const beforeDashes = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : undefined);
  const has = (...names: string[]) => beforeDashes.some((arg) => names.includes(arg));
  if (has('--help', '-h')) {
    return { kind: 'help', topic: beforeDashes.find((arg) => arg !== 'help' && Object.hasOwn(COMMANDS, arg)) };
  }
  if (has('--version', '-v')) return { kind: 'version' };

  const switches = new Set<string>();
  const values: Record<string, string | undefined> = {};
  const fields: Record<string, unknown> = {};
  const fieldFlags = new Set<string>();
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
      if (isField) {
        setRecipeField(fields, flag, value);
        fieldFlags.add(flag);
      } else {
        values[flag] = value;
      }
      continue;
    }
    if (equals === -1 && SWITCHES.includes(flag)) {
      switches.add(flag);
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option \`${arg}\`. See \`parsely help\`.`);
    }

    positionals.push(arg);
  }

  const [first, ...rest] = positionals;
  const command = isCommand(first) ? first : 'read';
  if (command === 'read' && first !== undefined) {
    if (!first.trim()) throw new Error('The recipe link or file is empty.');
    // A link has a dot or a colon, and a file that can be read has an extension.
    const isWord = (text: string) => text !== '-' && !/[.:/\\]/.test(text);
    if (isWord(first) && (rest.every(isWord) || rest.some((arg) => /^https?:/i.test(arg)))) throw unknownCommand(first, rest);
    if (rest.length > 0) throw new Error('Expected one recipe link or file. Quote paths that contain spaces.');
  }

  const given = [...fieldFlags, ...Object.keys(values), ...switches];
  const allowed = optionNames(command);
  for (const option of given) {
    if (!allowed.includes(option)) {
      throw new Error(`${option} does not apply to \`parsely ${command === 'read' ? '<link|file>' : command}\`.`);
    }
  }
  const onlyOne = (...options: string[]) => {
    const used = options.filter((option) => given.includes(option));
    if (used.length > 1) throw new Error(`Use only one of ${used.join(' and ')}.`);
  };
  if (command === 'list') onlyOne('--folder', '--favorites', '--pinned');
  if (command === 'read') onlyOne('--no-save', '--save');
  if (command === 'read') onlyOne('--no-save', '--folder');
  onlyOne('--json', '--markdown');

  const {
    '--output': output, '--folder': folder, '--cursor': cursor, '--api-url': apiUrl, '--input': input,
  } = values;
  const markdown = switches.has('--markdown');
  const json = switches.has('--json') || (!markdown && /\.json$/i.test(output ?? ''));
  const yes = switches.has('--yes');
  const limit = values['--limit'] === undefined ? MAX_LIMIT : parseLimit(values['--limit']);
  // Fail here even if the command never contacts Parsely, such as reading a link while signed out.
  if (apiUrl !== undefined) resolveApiBaseUrl(apiUrl, {});

  const common = { json, apiUrl };
  const print = { json, markdown, output, apiUrl };
  const expect = (count: number) => {
    if (rest.length !== count || rest.some((arg) => !arg.trim())) throw new Error(usageLine(command));
  };

  switch (command) {
    case 'help': {
      const [topic] = rest;
      if (topic !== undefined && !Object.hasOwn(COMMANDS, topic)) throw unknownCommand(topic, []);
      return { kind: 'help', topic };
    }
    case 'version':
    case 'guide':
    case 'logout':
      expect(0);
      return { kind: command };
    case 'login':
      expect(0);
      return { kind: 'login', browser: !switches.has('--no-browser'), apiUrl };
    case 'status':
      expect(0);
      return { kind: 'status', ...common };
    case 'list':
      expect(0);
      return {
        kind: 'list', limit, cursor, folder, favorites: switches.has('--favorites'), pinned: switches.has('--pinned'), ...print,
      };
    case 'search': {
      const query = rest.join(' ').trim();
      if (!query) throw new Error(usageLine(command));
      return { kind: 'search', query, limit, ...print };
    }
    case 'get':
      expect(1);
      return { kind: 'get', recipeId: rest[0]!, ...print };
    case 'create':
      expect(0);
      return { kind: 'create', fields, input, folder, ...common };
    case 'edit':
      expect(1);
      return { kind: 'edit', recipeId: rest[0]!, fields, input, ...common };
    case 'favorite':
    case 'pin':
      expect(1);
      return { kind: command, recipeId: rest[0]!, on: !switches.has('--off'), ...common };
    case 'move':
      expect(1);
      if (Boolean(folder) === switches.has('--no-folder')) throw new Error(usageLine(command));
      return { kind: 'move', recipeId: rest[0]!, folder: folder ?? null, ...common };
    case 'remove':
      expect(1);
      return { kind: 'remove', recipeId: rest[0]!, yes, ...common };
    case 'folders': {
      const [action] = rest;
      if (yes && action !== 'delete') throw new Error('--yes only applies to `parsely folders delete`.');
      if (action === undefined) return { kind: 'folders', ...common };
      if (action === 'create') {
        expect(2);
        return { kind: 'folder-create', name: rest[1]!, ...common };
      }
      if (action === 'rename') {
        expect(3);
        return { kind: 'folder-rename', folder: rest[1]!, name: rest[2]!, ...common };
      }
      if (action === 'delete') {
        expect(2);
        return { kind: 'folder-delete', folder: rest[1]!, yes, ...common };
      }
      throw new Error(usageLine(command));
    }
    default:
      return {
        kind: 'parse',
        input: first,
        save: switches.has('--no-save') ? false : switches.has('--save') || folder !== undefined || 'auto',
        folder,
        ...print,
      };
  }
}

/** The rule of Ink, which draws nothing where a program and not a person is watching. */
function isInCi(env: NodeJS.ProcessEnv): boolean {
  return env['CI'] !== '0' && env['CI'] !== 'false'
    && Object.keys(env).some((name) => name === 'CI' || name === 'CONTINUOUS_INTEGRATION' || name.startsWith('CI_'));
}

export function shouldBypassInteractiveTui(
  command: CliCommand,
  options: { stdoutIsTTY: boolean; stdinIsTTY: boolean; env?: NodeJS.ProcessEnv },
): boolean {
  if (command.kind !== 'get' && command.kind !== 'parse') return true;

  // The UI needs a keyboard as well as a screen.
  return (
    !options.stdinIsTTY
    || !options.stdoutIsTTY
    || isInCi(options.env ?? {})
    || command.json
    || command.markdown
    || Boolean(command.output)
    || (command.kind === 'parse' && (command.save === true || command.input === '-'))
  );
}
