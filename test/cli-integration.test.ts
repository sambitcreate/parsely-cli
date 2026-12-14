import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import React from 'react';
import { render } from 'ink';
import { App } from '../src/app.js';
import { runCliCommand } from '../src/cli-commands.js';
import { ENTER_ALT_SCREEN } from '../src/cli-runtime.js';
import { parseCliArgs } from '../src/utils/cli-args.js';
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
      const cmd = parseCliArgs(['login', TEST_API_KEY, '--api-url', server.baseUrl]);
      assert.equal(cmd.kind, 'login');
      await runCliCommand(cmd, { stdout: out.stream, stderr: err.stream, credentialOptions: credOpts, env: {} });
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
      const parsed = JSON.parse(out.read()) as { title: string; rating: number; recipeId: string };
      assert.equal(parsed.title, 'Crisp Herb Roast Chicken');
      assert.equal(parsed.rating, 4.8);
      assert.equal(parsed.recipeId, 'rec_url_1');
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

test('interactive TUI display handles s (save), c (copy), and e (export) shortcuts with inline feedback', async () => {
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

  const instance = render(
    React.createElement(App, {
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
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
    },
  );

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await wait(80);
  stdin.write('c');
  await wait(60);
  stdin.write('e');
  await wait(60);
  stdin.write('s');
  await wait(80);
  stdin.write('q');
  await instance.waitUntilExit();

  assert.equal(copyCount, 1);
  assert.equal(exportCount, 1);
  assert.equal(saveCount, 1);
  assert.match(output, /Copied Markdown to clipboard|Exported Markdown|Saved to your Parsely cookbook/);
});
