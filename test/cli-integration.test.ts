import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import React from 'react';
import { render } from 'ink';
import { App, type AppProps } from '../src/app.js';
import { runCliCommand } from '../src/cli-commands.js';
import { ENTER_ALT_SCREEN } from '../src/cli-runtime.js';
import { parseCliArgs } from '../src/utils/cli-args.js';
import { exitCodeForError } from '../src/utils/errors.js';
import type { Recipe } from '../src/services/scraper.js';

const TEST_API_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const SAMPLE_EPHEMERAL = {
  id: 'ephem_123',
  title: 'Crisp Herb Roast Chicken',
  description: 'Juicy roast chicken with lemon and thyme.',
  prepTime: 15,
  cookTime: 55,
  totalTime: 70,
  servings: 4,
  ingredients: [
    { id: 'i1', text: '1 whole chicken', checked: false },
    { id: 'i2', text: '2 lemons', checked: false },
  ],
  instructions: [
    { id: 's1', step: 1, text: 'Season chicken generously.' },
    { id: 's2', step: 2, text: 'Roast at 425°F for 55 minutes.' },
  ],
  originalUrl: 'https://example.com/roast-chicken',
  imageUrl: 'https://example.com/chicken.jpg',
  nutrition: { calories: '480 kcal', proteinContent: '44 g' },
  tags: ['dinner', 'chicken'],
  rating: 4.8,
  reviewCount: 84,
  yieldText: '4 servings',
  yieldQuantity: 4,
  yieldUnit: 'servings',
  ingredientSections: ['Chicken'],
  instructionSections: ['Roast'],
  video: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

function startMockParselyServer() {
  const requests: RecordedRequest[] = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    requests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body,
    });

    if (req.headers.authorization !== `Bearer ${TEST_API_KEY}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.url === '/mcp') {
      const method = body.method as string;
      const params = (body.params ?? {}) as Record<string, unknown>;
      if (method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }

      if (method === 'tools/call') {
        const name = params.name as string;
        let data: unknown = {};
        if (name === 'parsely_connection_status') {
          data = { authenticated: true, credential: 'api_key', access: 'cookbook-read-write' };
        } else if (name === 'parsely_list_folders') {
          data = { folders: [{ folderId: 'fol_weeknight', name: 'Weeknight', createdAt: 1 }] };
        } else if (name === 'parsely_list_recipes') {
          data = {
            recipes: [
              {
                recipeId: 'rec_1',
                title: 'Crisp Herb Roast Chicken',
                description: 'Juicy roast chicken.',
                imageUrl: null,
                folderId: 'fol_weeknight',
                isFavorite: true,
                isPinned: false,
                selectedServings: 4,
                totalTimeMinutes: 70,
                tags: ['dinner'],
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            nextCursor: null,
            hasMore: false,
          };
        } else if (name === 'parsely_search_recipes') {
          data = {
            query: (params.arguments as Record<string, unknown>)?.query ?? '',
            recipes: [
              {
                recipeId: 'rec_1',
                title: 'Crisp Herb Roast Chicken',
                description: 'Juicy roast chicken.',
                imageUrl: null,
                folderId: 'fol_weeknight',
                isFavorite: true,
                isPinned: false,
                selectedServings: 4,
                totalTimeMinutes: 70,
                tags: ['dinner'],
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          };
        } else if (name === 'parsely_get_recipe') {
          data = {
            recipe: {
              recipeId: 'rec_1',
              title: 'Crisp Herb Roast Chicken',
              description: 'Juicy roast chicken.',
              imageUrl: null,
              folderId: 'fol_weeknight',
              isFavorite: true,
              isPinned: false,
              selectedServings: 4,
              totalTimeMinutes: 70,
              tags: ['dinner'],
              createdAt: 1,
              updatedAt: 1,
              sourceUrl: 'https://example.com/roast-chicken',
              prepTimeMinutes: 15,
              cookTimeMinutes: 55,
              servings: 4,
              ingredients: [{ id: 'i1', text: '1 whole chicken', checked: false }],
              instructions: [{ id: 's1', step: 1, text: 'Roast until golden.' }],
              nutrition: { calories: '480 kcal' },
              difficulty: 'easy',
              truncated: false,
              revision: 'v1',
            },
          };
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { structuredContent: { ok: true, data } },
        }));
        return;
      }
    }

    if (req.url === '/api/parse') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        recipe: SAMPLE_EPHEMERAL,
        autoSaved: body.autoSave !== false,
        recipeId: body.autoSave !== false ? 'rec_url_1' : undefined,
        folderId: body.folderId ?? null,
      }));
      return;
    }

    if (req.url === '/api/parse/multimodal') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        recipe: {
          ...SAMPLE_EPHEMERAL,
          title: `Captured ${String(body.filename ?? body.kind)}`,
          originalUrl: 'parsely-cli://capture/abcdef0123456789',
        },
        saved: body.save === true,
        recipeId: body.save === true ? 'rec_priv_1' : undefined,
        folderId: body.folderId ?? null,
        isPrivate: true,
      }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function createCaptureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  let output = '';
  stream.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });
  return { stream, read: () => output };
}

test('end-to-end CLI flow: login, status, list, search, get, URL save, local multimodal save, stdin, logout', async () => {
  const server = await startMockParselyServer();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-e2e-'));

  try {
    const credOpts = { configDir: tempDir, keychainBackend: null, env: {} };

    // 1. Login
    {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const cmd = parseCliArgs(['login', '--api-url', server.baseUrl]);
      assert.equal(cmd.kind, 'login');
      await runCliCommand(cmd, {
        stdout: out.stream,
        stderr: err.stream,
        stdin: Readable.from([`${TEST_API_KEY}\n`]),
        stdinIsTTY: false,
        credentialOptions: credOpts,
        env: {},
      });
      assert.match(out.read(), /Logged in to Parsely/);
      assert.equal(out.read().includes(ENTER_ALT_SCREEN), false);
    }

    // 2. Status --json
    {
      const out = createCaptureStream();
      const cmd = parseCliArgs(['status', '--json']);
      assert.equal(cmd.kind, 'status');
      await runCliCommand(cmd, { stdout: out.stream, credentialOptions: credOpts, env: {} });
      const parsed = JSON.parse(out.read()) as { authenticated: boolean; source: string; apiUrl: string };
      assert.equal(parsed.authenticated, true);
      assert.equal(parsed.source, 'file');
      assert.equal(parsed.apiUrl, server.baseUrl);
    }

    // 3. List, Search, Get
    {
      const out = createCaptureStream();
      const cmd = parseCliArgs(['list', '--folder', 'Weeknight', '--json']);
      assert.equal(cmd.kind, 'list');
      await runCliCommand(cmd, { stdout: out.stream, credentialOptions: credOpts, env: {} });
      const parsed = JSON.parse(out.read()) as { recipes: Array<{ recipeId: string }> };
      assert.equal(parsed.recipes[0]?.recipeId, 'rec_1');
    }
    {
      const out = createCaptureStream();
      const cmd = parseCliArgs(['search', 'chicken', '--markdown']);
      assert.equal(cmd.kind, 'search');
      await runCliCommand(cmd, { stdout: out.stream, credentialOptions: credOpts, env: {} });
      assert.match(out.read(), /Crisp Herb Roast Chicken/);
    }
    {
      const out = createCaptureStream();
      const cmd = parseCliArgs(['get', 'rec_1', '--json']);
      assert.equal(cmd.kind, 'get');
      await runCliCommand(cmd, { stdout: out.stream, credentialOptions: credOpts, env: {} });
      const parsed = JSON.parse(out.read()) as { title: string; recipeId: string };
      assert.equal(parsed.title, 'Crisp Herb Roast Chicken');
      assert.equal(parsed.recipeId, 'rec_1');
    }

    // 4. Authenticated URL parse with --save --folder --json
    {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const cmd = parseCliArgs(['https://example.com/roast-chicken', '--save', '--folder', 'Weeknight', '--json']);
      assert.equal(cmd.kind, 'parse');
      await runCliCommand(cmd, { stdout: out.stream, stderr: err.stream, credentialOptions: credOpts, env: {} });
      const parsed = JSON.parse(out.read()) as { id: string; title: string; rating: number; recipeId: string };
      assert.equal(parsed.title, 'Crisp Herb Roast Chicken');
      assert.equal(parsed.rating, 4.8);
      assert.equal(parsed.recipeId, 'rec_url_1');
      assert.equal(parsed.id, 'rec_url_1', 'scripts pass .id to `get` and `edit`');
      assert.match(err.read(), /Saved to your Parsely cookbook/);
      assert.equal(out.read().includes(ENTER_ALT_SCREEN), false);
    }

    // 5. Local Markdown + Image files with --save --json
    const mdFile = path.join(tempDir, 'notes.md');
    fs.writeFileSync(mdFile, '# Chili\n- Beans\n1. Simmer.', 'utf8');
    {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const cmd = parseCliArgs([mdFile, '--save', '--folder', 'Weeknight', '--json']);
      assert.equal(cmd.kind, 'parse');
      await runCliCommand(cmd, { stdout: out.stream, stderr: err.stream, credentialOptions: credOpts, env: {} });
      const parsed = JSON.parse(out.read()) as { title: string; isPrivate: boolean; recipeId: string };
      assert.equal(parsed.isPrivate, true);
      assert.equal(parsed.recipeId, 'rec_priv_1');
      assert.match(err.read(), /Saved privately to your Parsely cookbook/);
    }

    const imgFile = path.join(tempDir, 'card.jpg');
    fs.writeFileSync(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    {
      const out = createCaptureStream();
      const cmd = parseCliArgs([imgFile, '--markdown']);
      assert.equal(cmd.kind, 'parse');
      await runCliCommand(cmd, { stdout: out.stream, credentialOptions: credOpts, env: {} });
      assert.match(out.read(), /^# Captured card\.jpg/m);
    }

    // 6. Piped stdin (`-`)
    {
      const out = createCaptureStream();
      const cmd = parseCliArgs(['-', '--json']);
      assert.equal(cmd.kind, 'parse');
      await runCliCommand(cmd, {
        stdout: out.stream,
        stdin: Readable.from(['# Quick Toast\n- Bread\n1. Toast.\n']),
        stdinIsTTY: false,
        stdoutIsTTY: false,
        credentialOptions: credOpts,
        env: {},
      });
      const parsed = JSON.parse(out.read()) as { isPrivate: boolean };
      assert.equal(parsed.isPrivate, true);
      assert.equal(out.read().includes(ENTER_ALT_SCREEN), false);
    }

    // Verify all requests carried X-Parsely-Client: cli
    assert.ok(server.requests.length >= 8);
    for (const req of server.requests) {
      assert.equal(req.headers['x-parsely-client'], 'cli');
    }

    // 7. Logout
    {
      const out = createCaptureStream();
      const cmd = parseCliArgs(['logout']);
      assert.equal(cmd.kind, 'logout');
      await runCliCommand(cmd, { stdout: out.stream, credentialOptions: credOpts, env: {} });
      assert.match(out.read(), /Logged out/);
    }
  } finally {
    await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('unauthenticated public URL falls back to local scraper without requiring OPENAI_API_KEY', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-unauth-'));
  try {
    const out = createCaptureStream();
    const cmd = parseCliArgs(['https://example.com/public-recipe', '--json']);
    assert.equal(cmd.kind, 'parse');
    let localCalled = false;

    await runCliCommand(cmd, {
      stdout: out.stream,
      credentialOptions: { configDir: tempDir, keychainBackend: null, env: {} },
      env: {},
      scrapeLocalUrl: async () => {
        localCalled = true;
        return {
          name: 'Local Fallback Soup',
          description: 'Extracted locally.',
          prepTime: 5,
          cookTime: 15,
          totalTime: 20,
          servings: 2,
          recipeIngredient: ['1 cup broth'],
          recipeInstructions: ['Heat broth.'],
          source: 'browser',
        };
      },
    });

    assert.equal(localCalled, true);
    const parsed = JSON.parse(out.read()) as { title: string; source: string };
    assert.equal(parsed.title, 'Local Fallback Soup');
    assert.equal(parsed.source, 'browser');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function loggedInEnv(apiUrl: string, dir: string) {
  const env = { PARSELY_API_KEY: TEST_API_KEY, PARSELY_API_URL: apiUrl };
  return { env, credentialOptions: { configDir: dir, keychainBackend: null, env } };
}

function parseCommand(args: string[]) {
  const command = parseCliArgs(args);
  assert.ok(command.kind !== 'help' && command.kind !== 'version');
  return command;
}

const localRecipe: Recipe = {
  name: 'Local Soup',
  prepTime: 0,
  cookTime: 0,
  totalTime: 0,
  servings: 2,
  recipeIngredient: ['1 cup broth'],
  recipeInstructions: ['Heat broth.'],
  source: 'browser',
};

test('a read falls back to local extraction when the cloud cannot serve it, but a rejected key or a save does not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-fallback-'));
  let status = 503;
  let body: object = { error: 'nope' };
  let localCalls = 0;
  const run = async (args: string[]) => {
    const out = createCaptureStream();
    const err = createCaptureStream();
    await runCliCommand(parseCommand(args), {
      ...loggedInEnv('https://parsely.us', dir),
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl: async () => Response.json(body, { status }),
      scrapeLocalUrl: async () => {
        localCalls += 1;
        return { ...localRecipe };
      },
    });
    return { out: out.read(), err: err.read() };
  };

  try {
    const read = await run(['https://example.com/soup', '--json']);
    assert.equal(JSON.parse(read.out).title, 'Local Soup');
    assert.match(read.err, /Parsed locally/);
    await assert.rejects(run(['https://example.com/soup', '--json', '--save']), /nope/);
    status = 401;
    await assert.rejects(run(['https://example.com/soup', '--json']), /nope/);
    assert.equal(localCalls, 1);

    status = 200;
    body = { success: false, error: 'service_unavailable' };
    assert.equal(JSON.parse((await run(['https://example.com/soup', '--json'])).out).title, 'Local Soup');
    await assert.rejects(run(['https://example.com/soup', '--json', '--save']));
    assert.equal(localCalls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreachable server is named, and a read still works locally', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-offline-'));
  const options = {
    ...loggedInEnv('https://parsely.us', dir),
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
    scrapeLocalUrl: async () => ({ ...localRecipe }),
  };
  const out = createCaptureStream();
  const err = createCaptureStream();
  try {
    await assert.rejects(runCliCommand(parseCommand(['list']), options), /Could not reach parsely\.us/);
    await runCliCommand(parseCommand(['https://example.com/soup', '--json']), {
      ...options, stdout: out.stream, stderr: err.stream,
    });
    assert.equal(JSON.parse(out.read()).title, 'Local Soup');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('redirects are refused so the key never follows them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-redirect-'));
  let targetHits = 0;
  const target = http.createServer((_req, res) => {
    targetHits += 1;
    res.end('{}');
  });
  const origin = http.createServer((_req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${(target.address() as { port: number }).port}/mcp` });
    res.end();
  });
  await new Promise<void>((done) => target.listen(0, '127.0.0.1', done));
  await new Promise<void>((done) => origin.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${(origin.address() as { port: number }).port}`;
    await assert.rejects(
      runCliCommand(parseCommand(['list']), loggedInEnv(url, dir)),
      /redirected the request/,
    );
    assert.equal(targetHits, 0);
  } finally {
    await new Promise<void>((done) => origin.close(() => done()));
    await new Promise<void>((done) => target.close(() => done()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--save exits non-zero when the server parsed but did not save', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-unsaved-'));
  const out = createCaptureStream();
  const err = createCaptureStream();
  try {
    const result = await runCliCommand(parseCommand(['https://example.com/soup', '--save', '--json']), {
      ...loggedInEnv('https://parsely.us', dir),
      stdout: out.stream,
      stderr: err.stream,
      fetchImpl: async () => Response.json({
        success: true, autoSaved: false, recipeId: 'rec_public', warning: 'Too many saves', recipe: SAMPLE_EPHEMERAL,
      }),
    });
    assert.equal(result.exitCode, 1);
    const printed = JSON.parse(out.read());
    assert.equal(printed.saved, false);
    assert.equal(printed.id, 'ephem_123', 'the ID of a recipe that is not in the cookbook must not replace this one');
    assert.match(err.read(), /Too many saves[\s\S]*not saved/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server text cannot carry terminal escapes, and auth codes become instructions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-escape-'));
  const out = createCaptureStream();
  try {
    await runCliCommand(parseCommand(['search', 'soup', '--markdown']), {
      ...loggedInEnv('https://parsely.us', dir),
      stdout: out.stream,
      fetchImpl: async () => Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            ok: true,
            data: {
              query: 'soup',
              recipes: [{ recipeId: 'r1', title: '\u001b]52;c;ZXZpbA==\u0007Soup\u009b2J\nx', tags: [] }],
            },
          },
        },
      }),
    });
    assert.equal(out.read(), '- **Soup x** — `r1`\n');

    await assert.rejects(
      runCliCommand(parseCommand(['list']), {
        ...loggedInEnv('https://parsely.us', dir),
        fetchImpl: async () => Response.json({ error: 'invalid_token' }, { status: 401 }),
      }),
      /Run `parsely login`/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('status exits non-zero when logged out, and --output keeps stdout empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-status-'));
  const credentialOptions = { configDir: dir, keychainBackend: null, env: {} };
  try {
    const out = createCaptureStream();
    const status = await runCliCommand(parseCommand(['status', '--json']), { stdout: out.stream, credentialOptions, env: {} });
    assert.equal(status.exitCode, 1);
    assert.equal(JSON.parse(out.read()).authenticated, false);

    const fileOut = createCaptureStream();
    const fileErr = createCaptureStream();
    await runCliCommand(parseCommand(['https://example.com/soup', '--json', '--output', 'soup.json']), {
      cwd: dir,
      stdout: fileOut.stream,
      stderr: fileErr.stream,
      credentialOptions,
      env: {},
      scrapeLocalUrl: async () => ({ ...localRecipe }),
    });
    assert.equal(fileOut.read(), '');
    assert.match(fileErr.read(), /Wrote recipe/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'soup.json'), 'utf8')).title, 'Local Soup');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Run the UI on a pretend terminal. */
function startTui(props: AppProps) {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    ref?: () => void;
    unref?: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  const stdout = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    columns?: number;
    rows?: number;
  };
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 40;

  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });

  const instance = render(React.createElement(App, props), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    // Write every frame. In CI, Ink otherwise writes only the last one.
    debug: true,
  });

  /** Wait until the screen shows this. */
  const see = async (text: RegExp, when: string) => {
    for (let waited = 0; !text.test(output) && waited < 5000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(output, text, when);
  };

  return {
    see,
    /** Press a key and wait until the screen shows its result. */
    press: async (key: string, notice: RegExp) => {
      output = '';
      stdin.write(key);
      await see(notice, `after pressing ${key}`);
    },
    quit: async () => {
      stdin.write('q');
      await instance.waitUntilExit();
    },
  };
}

test('interactive TUI display handles s (save), c (copy), and e (export) shortcuts with inline feedback', async () => {
  const sampleRecipe: Recipe = {
    name: 'Shortcut Test Pasta',
    description: 'Simple pasta.',
    prepTime: 5,
    cookTime: 10,
    totalTime: 15,
    servings: 2,
    recipeIngredient: ['pasta', 'butter'],
    recipeInstructions: ['Boil pasta.', 'Toss with butter.'],
    source: 'cloud',
    originalUrl: 'https://example.com/pasta',
  };

  let saveCount = 0;
  let copyCount = 0;
  let exportCount = 0;

  const tui = startTui({
    initialRecipe: sampleRecipe,
    onSaveRecipe: async () => {
      saveCount += 1;
      return { recipeId: 'rec_saved_1', isPrivate: false };
    },
    onCopyRecipe: () => {
      copyCount += 1;
    },
    onExportRecipe: () => {
      exportCount += 1;
      return '/tmp/shortcut-test-pasta.md';
    },
  });

  try {
    await tui.press('c', /Copied Markdown to clipboard/);
    await tui.press('e', /Exported Markdown to \/tmp\/shortcut-test-pasta\.md/);
    await tui.press('s', /Saved to your Parsely cookbook/);
    assert.deepEqual({ copyCount, exportCount, saveCount }, { copyCount: 1, exportCount: 1, saveCount: 1 });
  } finally {
    await tui.quit();
  }
});

test('pressing s on a file recipe that the server declines to save shows its reason, not "Saved"', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-tui-declined-'));
  let saveRequests = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { save } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { save: boolean };
    if (save) saveRequests += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true, recipe: SAMPLE_EPHEMERAL, saved: false, ...(save ? { warning: 'Your cookbook is full.' } : {}),
    }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));

  // The UI reads its login from the environment. Keep it away from the real one.
  const env = {
    PARSELY_API_KEY: TEST_API_KEY,
    PARSELY_API_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    PARSELY_DISABLE_KEYCHAIN: '1',
    XDG_CONFIG_HOME: dir,
  };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise<void>((done) => server.close(() => done()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const file = path.join(dir, 'notes.md');
  fs.writeFileSync(file, '# Roast chicken');
  const tui = startTui({ initialUrl: file });
  try {
    await tui.see(/1 whole chicken/, 'after parsing');
    await tui.press('s', /Your cookbook is full\./);
    // A recipe marked as saved would answer "Already saved" without a request.
    await tui.press('s', /Saving to Parsely/);
    await tui.see(/Your cookbook is full\./, 'after the second try');
    assert.equal(saveRequests, 2);
  } finally {
    await tui.quit();
  }
});

test('--save on a file passes on why the server did not save it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-file-unsaved-'));
  const err = createCaptureStream();
  try {
    const result = await runCliCommand(parseCommand(['-', '--save', '--json']), {
      ...loggedInEnv('https://parsely.us', dir),
      stdin: Readable.from(['# Soup']),
      stdout: createCaptureStream().stream,
      stderr: err.stream,
      fetchImpl: async () => Response.json({
        success: true, saved: false, warning: 'Your cookbook is full.', recipe: SAMPLE_EPHEMERAL,
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.match(err.read(), /Your cookbook is full\.[\s\S]*not saved/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cloud parse errors say what to do instead of printing server codes, and set the exit code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-parse-errors-'));
  const parse = async (input: string, status: number, body: unknown) => {
    try {
      await runCliCommand(parseCommand([input, '--save']), {
        ...loggedInEnv('https://parsely.us', dir),
        stdin: Readable.from(['# Soup']),
        stdout: createCaptureStream().stream,
        stderr: createCaptureStream().stream,
        fetchImpl: async () => Response.json(body, { status }),
      });
    } catch (error) {
      return { code: exitCodeForError(error), message: (error as Error).message };
    }
    return assert.fail('expected an error');
  };

  try {
    for (const input of ['https://example.com/soup', '-']) {
      for (const [status, body, code, message] of [
        [401, { error: 'invalid_token' }, 3, /expired or revoked\. Run `parsely login`/],
        [200, { success: false, error: 'invalid_token' }, 3, /Run `parsely login`/],
        [200, { success: false, error: 'insufficient_scope' }, 3, /does not have the access/],
        [200, { success: false, error: 'not_found' }, 4, /could not find/],
        [404, { error: 'Folder not found.' }, 4, /^Folder not found\.$/],
        [429, { error: 'rate_limited' }, 1, /Too many requests/],
        [503, { error: 'service_unavailable' }, 1, /temporarily unavailable/],
        // Sentences are written for people already, so they pass through.
        [422, { error: 'Could not find a recipe in this input.' }, 1, /^Could not find a recipe in this input\.$/],
        [500, null, 1, /HTTP 500/],
      ] as Array<[number, unknown, number, RegExp]>) {
        const result = await parse(input, status, body);
        assert.match(result.message, message);
        assert.equal(result.code, code, `${input} ${status} ${JSON.stringify(body)}`);
        assert.doesNotMatch(result.message, /[a-z]_[a-z]/, 'a bare server code');
      }
    }
    const olderServer = await parse('-', 404, { error: 'not_found' });
    assert.match(olderServer.message, /cannot read files or pasted text yet/);
    assert.equal(olderServer.code, 1);
    const wrongServer = await parse('https://example.com/soup', 404, null);
    assert.match(wrongServer.message, /cannot read recipe links/);
    assert.equal(wrongServer.code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('get prints the recipe instead of opening the UI when there is no keyboard', async () => {
  const server = await startMockParselyServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-no-keyboard-'));
  const get = async (stdinIsTTY: boolean) => {
    const out = createCaptureStream();
    const result = await runCliCommand(parseCommand(['get', 'rec_1']), {
      ...loggedInEnv(server.baseUrl, dir), stdout: out.stream, stdoutIsTTY: true, stdinIsTTY,
    });
    return { opensUi: result.openTui !== undefined, out: out.read() };
  };
  try {
    const piped = await get(false);
    assert.equal(piped.opensUi, false);
    assert.match(piped.out, /^# Crisp Herb Roast Chicken/);
    assert.deepEqual(await get(true), { opensUi: true, out: '' });
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
