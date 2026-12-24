import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCliArgs, shouldBypassInteractiveTui } from '../src/utils/cli-args.js';

test('parseCliArgs parses auth and cookbook subcommands', () => {
  assert.deepEqual(parseCliArgs(['login', '--api-url', 'http://localhost:3000']), {
    kind: 'login',
    apiUrl: 'http://localhost:3000',
  });

  assert.deepEqual(parseCliArgs(['logout']), { kind: 'logout' });
  assert.deepEqual(parseCliArgs(['status', '--json']), {
    kind: 'status',
    json: true,
    apiUrl: undefined,
  });

  assert.deepEqual(parseCliArgs(['list', '--limit', '10', '--folder', 'Dinner', '--favorites', '--json']), {
    kind: 'list',
    limit: 10,
    folder: 'Dinner',
    favorites: true,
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
  const interactiveParse = parseCliArgs(['https://example.com/recipe']);
  assert.equal(shouldBypassInteractiveTui(interactiveParse, { stdoutIsTTY: true, stdinIsTTY: true }), false);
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
  assert.throws(
    () => parseCliArgs(['login', key]),
    (error: unknown) => error instanceof Error && /shell history/.test(error.message) && !error.message.includes(key),
  );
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

test('--help and --version win over the rest of the command line', () => {
  assert.deepEqual(parseCliArgs(['list', '--help']), { kind: 'help' });
  assert.deepEqual(parseCliArgs(['--help', 'extra']), { kind: 'help' });
  assert.deepEqual(parseCliArgs(['--version', 'extra']), { kind: 'version' });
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
