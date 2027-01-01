import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GUIDE } from '../src/guide.js';
import { COMMANDS, helpText } from '../src/help.js';
import { parseCliArgs, shouldBypassInteractiveTui } from '../src/utils/cli-args.js';
import { exitCodeForError } from '../src/utils/errors.js';

test('parseCliArgs parses auth and cookbook subcommands', () => {
  assert.deepEqual(parseCliArgs(['login', '--api-url', 'http://localhost:3000']), {
    kind: 'login',
    browser: true,
    apiUrl: 'http://localhost:3000',
  });

  assert.deepEqual(parseCliArgs(['logout']), { kind: 'logout' });
  assert.deepEqual(parseCliArgs(['status', '--json']), {
    kind: 'status',
    json: true,
    apiUrl: undefined,
  });

  assert.deepEqual(parseCliArgs(['list', '--limit', '10', '--folder', 'Dinner', '--json']), {
    kind: 'list',
    limit: 10,
    cursor: undefined,
    folder: 'Dinner',
    favorites: false,
    pinned: false,
    json: true,
    markdown: false,
    output: undefined,
    apiUrl: undefined,
  });

  assert.deepEqual(parseCliArgs(['search', 'lemon', 'pasta', '--limit=5']), {
    kind: 'search',
    query: 'lemon pasta',
    limit: 5,
    json: false,
    markdown: false,
    output: undefined,
    apiUrl: undefined,
  });

  assert.deepEqual(parseCliArgs(['get', 'rec_123', '--markdown', '-o', 'out.md']), {
    kind: 'get',
    recipeId: 'rec_123',
    json: false,
    markdown: true,
    output: 'out.md',
    apiUrl: undefined,
  });
});

test('parseCliArgs parses multimodal parse flags and stdin marker', () => {
  assert.deepEqual(parseCliArgs(['-', '--save', '--folder=Weeknight', '--json']), {
    kind: 'parse',
    input: '-',
    save: true,
    folder: 'Weeknight',
    json: true,
    markdown: false,
    output: undefined,
    apiUrl: undefined,
  });
});

test('shouldBypassInteractiveTui bypasses TUI for non-interactive flags and piped streams', () => {
  for (const args of [['recipe.md', '--folder', 'Dinner'], ['recipe.md', '-o', '-']]) {
    assert.equal(shouldBypassInteractiveTui(parseCliArgs(args), { stdoutIsTTY: true, stdinIsTTY: true }), true);
  }

  const interactiveParse = parseCliArgs(['https://example.com/recipe']);
  assert.equal(shouldBypassInteractiveTui(interactiveParse, { stdoutIsTTY: true, stdinIsTTY: true }), false);
  assert.equal(shouldBypassInteractiveTui(parseCliArgs(['recipe.md', '--no-save']), { stdoutIsTTY: true, stdinIsTTY: true }), false);
  assert.equal(shouldBypassInteractiveTui(interactiveParse, { stdoutIsTTY: false, stdinIsTTY: true }), true);

  const jsonParse = parseCliArgs(['https://example.com/recipe', '--json']);
  assert.equal(shouldBypassInteractiveTui(jsonParse, { stdoutIsTTY: true, stdinIsTTY: true }), true);

  const saveParse = parseCliArgs(['recipe.md', '--save']);
  assert.equal(shouldBypassInteractiveTui(saveParse, { stdoutIsTTY: true, stdinIsTTY: true }), true);

  const pipedStdin = parseCliArgs([]);
  assert.equal(shouldBypassInteractiveTui(pipedStdin, { stdoutIsTTY: true, stdinIsTTY: false }), true);
  assert.equal(shouldBypassInteractiveTui(pipedStdin, { stdoutIsTTY: true, stdinIsTTY: true }), false);

  const ttyGet = parseCliArgs(['get', 'rec_1']);
  assert.equal(shouldBypassInteractiveTui(ttyGet, { stdoutIsTTY: true, stdinIsTTY: true }), false);
  assert.equal(shouldBypassInteractiveTui(ttyGet, { stdoutIsTTY: false, stdinIsTTY: true }), true);

  // `parsely <url> </dev/null` has a screen but no keyboard.
  for (const command of [interactiveParse, ttyGet]) {
    assert.equal(shouldBypassInteractiveTui(command, { stdoutIsTTY: true, stdinIsTTY: false }), true);
  }
});

test('parseCliArgs refuses an API key on the command line without echoing it', () => {
  const key = `parsely_mcp_v1_${'a'.repeat(16)}_${'b'.repeat(43)}`;
  for (const args of [
    ['login', key], [key], [`${key},`], [`PARSELY_API_KEY=${key}`], [`--${key}`], ['list', '--cursor', key], [`https://parsely.us/${key}`, '--help'],
  ]) {
    assert.throws(
      () => parseCliArgs(args),
      (error: unknown) => error instanceof Error && /shell history/.test(error.message) && !error.message.includes(key.slice(-20)),
    );
  }
});

test('parseCliArgs keeps --limit within the server page size and passes --cursor', () => {
  for (const bad of ['0', '21', '5abc', '-1']) {
    assert.throws(() => parseCliArgs(['list', '--limit', bad]), /1 to 20/);
  }
  const command = parseCliArgs(['list', '--limit=20', '--cursor', 'abc']);
  assert.equal(command.kind === 'list' && command.limit, 20);
  assert.equal(command.kind === 'list' && command.cursor, 'abc');
});

test('parseCliArgs rejects extra positional arguments', () => {
  assert.throws(() => parseCliArgs(['my', 'recipe.pdf']), /Quote paths/);
});

test('the UI does not open where Ink would draw nothing', () => {
  const bypasses = (args: string[], env: NodeJS.ProcessEnv) => (
    shouldBypassInteractiveTui(parseCliArgs(args), { stdoutIsTTY: true, stdinIsTTY: true, env })
  );
  for (const args of [[], ['https://example.com/recipe'], ['get', 'rec_1']]) {
    for (const env of [{ CI: 'true' }, { CI: '' }, { CONTINUOUS_INTEGRATION: '1' }, { CI_JOB_ID: '7' }]) {
      assert.equal(bypasses(args, env), true, JSON.stringify(env));
    }
    for (const env of [{}, { CI: 'false' }, { CI: '0', CI_JOB_ID: '7' }, { CIVIC: '1' }]) {
      assert.equal(bypasses(args, env), false, JSON.stringify(env));
    }
  }
});

test('--help and --version win over the rest of the command line, also when that is wrong', () => {
  for (const [args, topic] of [
    [['list', '--help'], 'list'],
    [['help', 'list'], 'list'],
    [['help', 'read'], 'read'],
    [['edit', '--bogus', '--help'], 'edit'],
    [['list', '--limt', '5', '-h'], 'list'],
    [['list', '--json', '--help', '--limit'], 'list'],
    [['folders', 'create', '--help'], 'folders'],
    [['--help', 'extra'], undefined],
    [['help'], undefined],
    [['help', '--help'], undefined],
  ] as Array<[string[], string | undefined]>) {
    assert.deepEqual(parseCliArgs(args), { kind: 'help', topic }, args.join(' '));
  }
  for (const args of [['--version', 'extra'], ['version'], ['-v', '--bogus']]) {
    assert.deepEqual(parseCliArgs(args), { kind: 'version' });
  }
  const recipe = parseCliArgs(['create', '--title=--help']);
  assert.equal(recipe.kind, 'create');
});

test('a mistyped command is a usage error with a suggestion, not a website', () => {
  for (const [args, message] of [
    [['folder'], /^Unknown command `folder`\. Did you mean `folders`\?/],
    [['lst', '--json'], /Did you mean `list`\?/],
    [['serch', 'chicken', 'soup'], /Did you mean `search`\?/],
    [['favourite', 'rec_1'], /Did you mean `favorite`\?/],
    [['delete', 'rec_1'], /Did you mean `remove`\?/],
    [['help', 'folder'], /Did you mean `folders`\?/],
    [['constructor'], /^Unknown command `constructor`\. See `parsely help`\.$/],
    [['chicken soup'], /^Unknown command/],
    [['save', 'https://example.com/pie'], /To read a link, give only the link\./],
    [['read', 'https://example.com/pie'], /To read a link, give only the link\./],
  ] as Array<[string[], RegExp]>) {
    assert.throws(() => parseCliArgs(args), (error: Error) => {
      assert.match(error.message, message);
      assert.equal(exitCodeForError(error), 2);
      return true;
    }, args.join(' '));
  }
  for (const input of ['example.com', 'example.com/pie', './pie', 'pie.md', '-', 'file:///tmp/pie.md']) {
    const command = parseCliArgs([input]);
    assert.equal(command.kind === 'parse' && command.input, input);
  }
});

test('a recipe is saved unless told not to, and a folder means that it must be', () => {
  const save = (...args: string[]) => {
    const command = parseCliArgs(['pie.md', ...args]);
    return command.kind === 'parse' && command.save;
  };
  assert.equal(save(), 'auto');
  assert.equal(save('--save'), true);
  assert.equal(save('--no-save'), false);
  assert.equal(save('--folder', 'Dinner'), true);
  assert.throws(() => save('--no-save', '--save'), /only one of --no-save and --save/);
  assert.throws(() => save('--no-save', '--folder', 'Dinner'), /only one of --no-save and --folder/);
});

test('options that exclude each other are refused', () => {
  assert.throws(() => parseCliArgs(['list', '--folder', 'Dinner', '--favorites']), /only one of --folder and --favorites/);
  assert.throws(() => parseCliArgs(['list', '--favorites', '--pinned']), /only one of/);
  assert.throws(() => parseCliArgs(['search', 'soup', '--json', '--markdown']), /only one of --json and --markdown/);
});

test('a file name that ends in .json means JSON, unless Markdown is asked for', () => {
  const json = (...args: string[]) => {
    const command = parseCliArgs(['get', 'rec_1', ...args]);
    return command.kind === 'get' && command.json;
  };
  assert.equal(json('-o', 'soup.JSON'), true);
  assert.equal(json('-o', 'soup.json', '--markdown'), false);
  assert.equal(json('-o', 'soup.md'), false);
});

test('an example or a command in the help, the guide and the README is one that the parser accepts', () => {
  const commandsIn = (text: string) => text.split('\n')
    .filter((line) => /^  (parsely|cat) /.test(line))
    .flatMap((line) => line.split(' | '))
    .map((part) => part.replace(/ <\s.*$/, '').trim())
    .filter((part) => part.startsWith('parsely '));
  const words = (line: string) => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!).slice(1);

  const guide = commandsIn(GUIDE);
  assert.ok(guide.length > 15);
  const examples = Object.keys(COMMANDS).flatMap((name) => commandsIn(helpText(name).split(/Examples?:\n/)[1]!));
  const readme = [...readFileSync(new URL('../README.md', import.meta.url), 'utf8').matchAll(/^```(?:bash|console)\n([\s\S]*?)^```$/gm)]
    .flatMap(([, block]) => commandsIn(block!.replace(/^(?:\$ )?/gm, '  ').replaceAll(' 2>/dev/null', '')));
  assert.ok(readme.length > 10);
  for (const line of [...guide, ...examples, ...readme]) {
    assert.doesNotThrow(() => parseCliArgs(words(line)), line);
  }

  // Every command is in both the overview and the guide, apart from those that are about themselves.
  const used = new Set(guide.map((line) => words(line)[0]));
  for (const name of Object.keys(COMMANDS)) {
    if (!['read', 'help', 'version'].includes(name)) assert.match(helpText(), new RegExp(`\\b${name}\\b`));
    if (!['read', 'help', 'version', 'guide', 'login', 'logout'].includes(name)) assert.ok(used.has(name), name);
  }
});

test('the overview fits on one screen, and the guide stays short', () => {
  const lines = helpText().split('\n');
  assert.ok(lines.length < 24, `${lines.length} lines`);
  assert.ok(lines.every((line) => line.length <= 80));
  assert.ok(GUIDE.split('\n').length < 80);
});

test('an option is never taken as the value of the option before it', () => {
  for (const args of [
    ['get', 'rec_1', '-o', '--json'],
    ['get', 'rec_1', '--output', '-s'],
    ['list', '--folder', '--favorites'],
    ['list', '--cursor', '--'],
    ['create', '--title', '--json'],
    ['create', '--ingredient', '--step', 'Mix.'],
    ['edit', 'rec_1', '--input', '--json'],
    ['create', '--title'],
  ]) {
    assert.throws(() => parseCliArgs(args), /Missing value after --/, args.join(' '));
  }
});

test('values may start with a dash when they cannot be mistaken for an option, or after =', () => {
  const command = parseCliArgs([
    'create', '--title=--json', '--description=-Quick-', '--ingredient', '- butter', '--step', '-', '--input', '-',
  ]);
  assert.ok(command.kind === 'create');
  assert.deepEqual(command.fields, {
    title: '--json', description: '-Quick-', ingredients: ['- butter'], instructions: ['-'],
  });
  assert.equal(command.input, '-');
  assert.equal(command.json, false);
  const list = parseCliArgs(['list', '--folder=-Archive']);
  assert.equal(list.kind === 'list' && list.folder, '-Archive');
});
