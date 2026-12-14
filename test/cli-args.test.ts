import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCliArgs, shouldBypassInteractiveTui } from '../src/utils/cli-args.js';

test('parseCliArgs parses auth and cookbook subcommands', () => {
  assert.deepEqual(parseCliArgs(['login', 'parsely_mcp_v1_abc', '--api-url', 'http://localhost:3000']), {
    kind: 'login',
    apiKey: 'parsely_mcp_v1_abc',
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
});
