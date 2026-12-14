export type CliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'login'; apiKey?: string; apiUrl?: string }
  | { kind: 'logout' }
  | { kind: 'status'; json: boolean; apiUrl?: string }
  | {
      kind: 'list';
      limit?: number;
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

export function parseCliArgs(argv: string[]): CliCommand {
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
  let apiUrl: string | undefined;

  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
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
      const next = argv[++i];
      const parsed = Number.parseInt(next ?? '', 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error('Invalid value for --limit. Expected a positive integer.');
      }
      limit = parsed;
      continue;
    }
    if (arg.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error('Invalid value for --limit. Expected a positive integer.');
      }
      limit = parsed;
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

  if (first === 'login') {
    return { kind: 'login', apiKey: rest[0], apiUrl };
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
    return {
      kind: 'get',
      recipeId,
      json,
      markdown,
      output,
      apiUrl,
    };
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
  if (
    command.kind === 'help'
    || command.kind === 'version'
    || command.kind === 'login'
    || command.kind === 'logout'
    || command.kind === 'status'
    || command.kind === 'list'
    || command.kind === 'search'
  ) {
    return true;
  }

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
