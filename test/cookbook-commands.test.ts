import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runCliCommand } from '../src/cli-commands.js';
import { saveCredentials } from '../src/services/credentials.js';
import { parseCliArgs } from '../src/utils/cli-args.js';
import { exitCodeForError } from '../src/utils/errors.js';
import { startFakeMcpServer } from './support/fake-mcp-server.js';

const API_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;
const cliPath = fileURLToPath(new URL('../src/cli.tsx', import.meta.url));
const tsxPath = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));

/** Start a cookbook and return a way to run commands against it, as if without a terminal. */
async function setup(t: TestContext, options: Partial<Parameters<typeof startFakeMcpServer>[0]> = {}) {
  const server = await startFakeMcpServer({ apiKey: API_KEY, ...options });
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-cookbook-'));
  t.after(async () => {
    await server.close();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  const cli = async (args: string[], run: { stdin?: string; apiKey?: string | null } = {}) => {
    const apiKey = run.apiKey === undefined ? API_KEY : run.apiKey;
    const env = { PARSELY_API_URL: server.baseUrl, ...(apiKey ? { PARSELY_API_KEY: apiKey } : {}) };
    let out = '';
    const stdout = new PassThrough().on('data', (chunk) => { out += chunk; });
    try {
      const { exitCode } = await runCliCommand(parseCommand(args), {
        stdout,
        stderr: new PassThrough(),
        stdin: Readable.from(run.stdin ? [run.stdin] : []),
        stdinIsTTY: false,
        stdoutIsTTY: false,
        cwd: configDir,
        env,
        credentialOptions: { configDir, keychainBackend: null, env },
      });
      return { code: exitCode ?? 0, out, err: '' };
    } catch (error) {
      return { code: exitCodeForError(error), out, err: (error as Error).message };
    }
  };
  return { server, cli, configDir };
}

function parseCommand(args: string[]) {
  const command = parseCliArgs(args);
  assert.ok(command.kind !== 'help' && command.kind !== 'version');
  return command;
}

test('create saves a private recipe from flags, in the named folder', async (t) => {
  const { server, cli } = await setup(t);
  server.addFolder('Breakfast');
  server.addFolder('Lunch');
  const dinner = server.addFolder('Dinner');

  const result = await cli([
    'create', '--title', 'Toast', '--ingredient', '2 slices bread', '--ingredient=- butter',
    '--step', 'Toast it.', '--servings', '1', '--cook-time', '3', '--tag', 'quick', '--folder', 'dinner', '--json',
  ]);

  assert.equal(result.code, 0, result.err);
  const printed = JSON.parse(result.out);
  const stored = server.recipes.get(printed.recipeId);
  assert.deepEqual(
    { title: stored?.title, ingredients: stored?.ingredients, cook: stored?.cookTimeMinutes, folderId: stored?.folderId },
    { title: 'Toast', ingredients: ['2 slices bread', '- butter'], cook: 3, folderId: dinner },
  );
  assert.equal(printed.isPrivate, true);

  const edited = JSON.parse((await cli(['edit', printed.recipeId, '--title', 'Better toast', '--json'])).out);
  assert.notEqual(edited.isPrivate, false, 'must not report a private recipe as shared');
});

test('get, edit and conflict: a list edit needs the current revision and never overwrites a newer version', async (t) => {
  const { server, cli } = await setup(t);
  const { recipeId } = server.addRecipe({ title: 'Soup', ingredients: ['1 onion', 'salt'] });

  const noRevision = await cli(['edit', recipeId, '--ingredient', '2 onions']);
  assert.equal(noRevision.code, 2);
  assert.match(noRevision.err, new RegExp(`parsely get ${recipeId} --json`));

  const { revision } = JSON.parse((await cli(['get', recipeId, '--json'])).out);
  const input = JSON.stringify({ ingredients: ['2 onions', 'salt'], title: 'From input', expectedRevision: revision });
  const edited = await cli(['edit', recipeId, '--input', '-', '--title', 'Onion soup', '--json'], { stdin: input });
  assert.equal(edited.code, 0, edited.err);
  assert.deepEqual(server.recipes.get(recipeId)?.ingredients, ['2 onions', 'salt']);
  assert.equal(server.recipes.get(recipeId)?.title, 'Onion soup');
  assert.notEqual(JSON.parse(edited.out).revision, revision);

  const stale = await cli(['edit', recipeId, '--step', 'Burn it.', '--revision', revision]);
  assert.equal(stale.code, 5);
  assert.match(stale.err, new RegExp(`Run \`parsely get ${recipeId} --json\` again`));
  assert.deepEqual(server.recipes.get(recipeId)?.instructions, ['Chop.']);
});

test('edit clears a field with an empty value', async (t) => {
  const { server, cli } = await setup(t);
  const { recipeId } = server.addRecipe({ title: 'Soup', description: 'Old' });
  assert.equal((await cli(['edit', recipeId, '--description', ''])).code, 0);
  assert.equal(server.recipes.get(recipeId)?.description, '');
});

test('move files a recipe by folder name and back to All Recipes', async (t) => {
  const { server, cli } = await setup(t);
  const lower = server.addFolder('dinner');
  const upper = server.addFolder('Dinner');
  const { recipeId } = server.addRecipe({ title: 'Soup' });

  const moved = await cli(['move', recipeId, '--folder', 'Dinner', '--json']);
  assert.equal(moved.code, 0, moved.err);
  assert.equal(JSON.parse(moved.out).folderId, upper);
  assert.equal(server.recipes.get(recipeId)?.folderId, upper);

  const ambiguous = await cli(['move', recipeId, '--folder', 'DINNER']);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.err, /More than one folder/);

  assert.equal((await cli(['move', recipeId, '--folder', lower])).code, 0);
  assert.equal(server.recipes.get(recipeId)?.folderId, lower);
  assert.equal((await cli(['move', recipeId, '--no-folder'])).code, 0);
  assert.equal(server.recipes.get(recipeId)?.folderId, null);
});

test('folders lists every page, creates once, and renames without clobbering', async (t) => {
  const { server, cli } = await setup(t);
  for (const name of ['A', 'B', 'C', 'D', 'E']) server.addFolder(name);

  const listed = JSON.parse((await cli(['folders', '--json'])).out);
  assert.deepEqual(listed.folders.map((folder: { name: string }) => folder.name), ['A', 'B', 'C', 'D', 'E']);

  const first = JSON.parse((await cli(['folders', 'create', 'Week night', '--json'])).out);
  const again = JSON.parse((await cli(['folders', 'create', 'Week night', '--json'])).out);
  assert.deepEqual([first.created, again.created], [true, false]);
  assert.equal(server.folders.size, 6);

  const taken = await cli(['folders', 'rename', 'Week night', 'A']);
  assert.equal(taken.code, 5);
  assert.match(taken.err, /already has that name/);
  assert.equal((await cli(['folders', 'rename', 'Week night', 'Weekend'])).code, 0);
  assert.equal(server.folders.get(first.folder.folderId), 'Weekend');

  const reserved = await cli(['folders', 'create', 'All Recipes']);
  assert.equal(reserved.code, 1);
  assert.match(reserved.err, /did not accept this folder name/);
});

test('remove and folders delete change nothing without --yes when stdin is not a terminal', async (t) => {
  const { server, cli } = await setup(t);
  const folderId = server.addFolder('Dinner');
  const { recipeId } = server.addRecipe({ title: 'Soup', folderId });

  // Piping an answer is not a confirmation either.
  for (const args of [['remove', recipeId], ['folders', 'delete', 'Dinner']]) {
    const refused = await cli(args, { stdin: 'y\n' });
    assert.equal(refused.code, 2);
    assert.match(refused.err, /--yes/);
  }
  assert.equal(server.recipes.size, 1);
  assert.equal(server.folders.size, 1);

  const deleted = await cli(['folders', 'delete', 'Dinner', '--yes', '--json']);
  assert.equal(JSON.parse(deleted.out).deleted, true);
  assert.equal(server.folders.size, 0);
  assert.equal(server.recipes.get(recipeId)?.folderId, null);

  const removed = await cli(['remove', recipeId, '--yes']);
  assert.equal(removed.code, 0, removed.err);
  assert.equal(server.recipes.size, 0);

  const again = await cli(['remove', recipeId, '--yes']);
  assert.equal(again.code, 4);
  assert.equal(again.out, '');
});

test('in a terminal, remove and folders delete name the target and act only on yes', async (t) => {
  const { server, configDir } = await setup(t);
  server.addFolder('Dinner');
  const { recipeId } = server.addRecipe({ title: 'Grandma\nsoup' });
  const env = { PARSELY_API_KEY: API_KEY, PARSELY_API_URL: server.baseUrl };

  const answer = (args: string[], reply: string | null) => {
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    let asked = '';
    stderr.on('data', (chunk) => {
      asked += chunk;
      if (!asked.includes('[y/N]') || stdin.writableEnded) return;
      stdin.end(reply === null ? undefined : `${reply}\n`);
    });
    const run = runCliCommand(parseCommand(args), {
      stdin, stderr, stdout: new PassThrough(), stdinIsTTY: true, env,
      credentialOptions: { configDir, keychainBackend: null, env },
    });
    return { asked: () => asked, run };
  };

  // Enter, "no", and closing the terminal (Ctrl+D) all keep the recipe.
  for (const reply of ['', 'n', null]) {
    const { run, asked } = answer(['remove', recipeId], reply);
    await assert.rejects(run, /Nothing was changed/);
    assert.match(asked(), /Remove "Grandma soup"/);
    assert.equal(server.recipes.size, 1);
  }
  await answer(['remove', recipeId], 'y').run;
  assert.equal(server.recipes.size, 0);

  const kept = answer(['folders', 'delete', 'dinner'], 'n');
  await assert.rejects(kept.run, /Nothing was changed/);
  assert.match(kept.asked(), /Delete folder "Dinner"/);
  assert.equal(server.folders.size, 1);
  await answer(['folders', 'delete', 'dinner'], 'yes').run;
  assert.equal(server.folders.size, 0);
});

test('a read-only key, a rejected key, and no key are told apart from an older server', async (t) => {
  const readOnly = await setup(t, { access: 'cookbook-read' });
  readOnly.server.addFolder('Dinner');
  const { recipeId } = readOnly.server.addRecipe({ title: 'Soup' });
  for (const args of [
    ['create', '--title', 'T', '--ingredient', 'i', '--step', 's'],
    ['edit', recipeId, '--title', 'T'],
    ['move', recipeId, '--folder', 'Dinner'],
    ['remove', recipeId, '--yes'],
    ['folders', 'create', 'New'],
    ['folders', 'rename', 'Dinner', 'New'],
    ['folders', 'delete', 'Dinner', '--yes'],
  ]) {
    const refused = await readOnly.cli(args);
    assert.equal(refused.code, 3, args.join(' '));
    assert.match(refused.err, /^This key is read only\. Create one with Full access to save recipes\.$/);
    assert.equal(refused.out, '');
  }
  assert.equal((await readOnly.cli(['folders'])).code, 0);

  const wrongKey = await readOnly.cli(['folders'], { apiKey: API_KEY.replace(/d/g, 'e') });
  assert.equal(wrongKey.code, 3);
  assert.match(wrongKey.err, /expired or revoked/);
  const loggedOut = await readOnly.cli(['remove', recipeId, '--yes'], { apiKey: null });
  assert.equal(loggedOut.code, 3);
  assert.match(loggedOut.err, /Not logged in/);

  const malformed = await readOnly.cli(['folders'], { apiKey: 'not-a-key' });
  assert.equal(malformed.code, 3);
  assert.match(malformed.err, /Invalid Parsely API key format/);

  const older = await setup(t, { without: ['parsely_create_recipe'] });
  const unsupported = await older.cli(['create', '--title', 'T', '--ingredient', 'i', '--step', 's']);
  assert.equal(unsupported.code, 1);
  assert.match(unsupported.err, /does not support this command yet/);
});

test('a stored key is refused for another server as an access problem, without a request', async (t) => {
  const { server, cli, configDir } = await setup(t);
  saveCredentials(API_KEY, 'https://parsely.example.test', { configDir, keychainBackend: null, env: {} });

  for (const args of [['folders'], ['status'], ['https://recipe.example.test/soup', '--save']]) {
    const refused = await cli(args, { apiKey: null });
    assert.equal(refused.code, 3, args.join(' '));
    assert.match(refused.err, /belongs to https:\/\/parsely\.example\.test and was not sent/);
  }
  assert.deepEqual(server.calls, []);
});

test('login refuses a malformed key as an access problem and stores nothing', async (t) => {
  const { cli, configDir } = await setup(t);
  const refused = await cli(['login'], { stdin: 'not-a-key\n', apiKey: null });
  assert.equal(refused.code, 3);
  assert.match(refused.err, /Invalid Parsely API key format/);
  assert.deepEqual(fs.readdirSync(configDir), []);
});

test('bad input is explained: misuse exits 2 before any request, server limits exit 1', async (t) => {
  const { server, cli, configDir } = await setup(t);
  const { recipeId } = server.addRecipe({ title: 'Soup' });
  fs.writeFileSync(path.join(configDir, 'recipe.json'), JSON.stringify({ title: 'T', ingredients: 'flour', steps: [] }));

  const complete = ['create', '--title', 'T', '--ingredient', 'i', '--step', 's'];
  for (const [args, message] of [
    [['create', '--title', 'T', '--ingredient', 'i'], /instructions is required/],
    [['create', '--input', 'recipe.json'], /ingredients .*expected array.*"steps"/],
    [['create', '--title', 'T', '--ingredient', 'i', '--step', 's', '--personal-notes', 'n'], /personalNotes/],
    [['edit', recipeId], /Nothing to change/],
    [['edit', recipeId, '--servings', 'four'], /--servings/],
    [['edit', recipeId, '--title', 'T', '--output', 'x.json'], /--output/],
    [['move', recipeId], /--no-folder/],
    [['list', '--title', 'T'], /only apply to/],
    [['folders', 'create', 'Week', 'night'], /Quote names/],
    [['folders', 'remove', 'Dinner'], /Usage/],
    [['remove', recipeId, '--folder', 'Dinner'], /--folder does not apply/],
    [[...complete, '--folder='], /Missing value after --folder/],
    [['list', '--cursor='], /Missing value after --cursor/],
    [[...complete, '--no-folder'], /--no-folder does not apply/],
    [[...complete, '--yes'], /--yes does not apply/],
    [[...complete, '--limit', '3'], /--limit does not apply/],
    [[...complete, '--save'], /--save does not apply/],
    [[...complete, '--favorites'], /--favorites does not apply/],
    [['get', recipeId, 'extra'], /one recipe ID/],
    [['list', 'Dinner'], /takes options only/],
    [['status', 'extra'], /takes options only/],
    [['logout', 'extra'], /takes options only/],
    [['login', '--json'], /--json does not apply to `parsely login`/],
    [['logout', '--json'], /--json does not apply/],
    [['logout', '--api-url', 'https://example.com'], /--api-url does not apply/],
    [['folders', '--yes'], /--yes does not apply/],
    [['folders', 'create', 'Foo', '--yes'], /--yes does not apply to `parsely folders create`/],
    [['folders', 'rename', 'Foo', 'Bar', '--yes'], /--yes does not apply/],
    [[''], /URL or file is empty/],
    [['  ', '--json'], /URL or file is empty/],
    [['--', ''], /URL or file is empty/],
    [['get', recipeId, '--output', ' '], /Missing value after --output/],
    [['list', '--folder', ''], /Missing value after --folder/],
    [['login', '--api-url', 'not-a-url'], /Invalid Parsely API URL/],
    [['status', '--api-url=http://parsely.us'], /must use https/],
    [['list', '--api-url', 'https://user:pass@parsely.us'], /username or password/],
    [['status', '--api-url', '   '], /Missing value after --api-url/],
    [['https://recipe.example.test/soup', '--api-url', 'ftp://parsely.us'], /must use https/],
  ] as Array<[string[], RegExp]>) {
    const result = await cli(args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.err}`);
    assert.match(result.err, message);
  }
  assert.deepEqual(server.calls, []);

  const limit = await cli(['edit', recipeId, '--servings', '0']);
  assert.equal(limit.code, 1);
  assert.match(limit.err, /^Parsely did not accept this input: .*at servings$/m);
  const badId = await cli(['remove', 'nonsense', '--yes']);
  assert.match(badId.err, /did not accept this recipe ID/);
});

test('create warns about duplicates when the recipe may have been saved without an answer', async () => {
  const env = { PARSELY_API_KEY: API_KEY };
  const create = (fetchImpl: typeof fetch) => runCliCommand(
    parseCommand(['create', '--title', 'T', '--ingredient', 'i', '--step', 's']),
    { env, credentialOptions: { keychainBackend: null, env }, fetchImpl },
  );
  const warning = /Check `parsely list` before you retry/;

  await assert.rejects(create(async () => { throw new TypeError('socket hang up'); }), warning);
  await assert.rejects(
    create(async () => new Response('<h1>Gateway Timeout</h1>', { status: 504 })),
    /HTTP 504\)\. Check `parsely list` before you retry/,
  );
  // The request succeeded, but the answer is cut short, not JSON, or has no recipe in it.
  const answer = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, result });
  for (const body of [
    '',
    '{"jsonrpc":"2.0","id":1,"resu',
    '<h1>OK</h1>',
    '{}',
    answer({ content: [{ type: 'text', text: 'Saved!' }] }),
    answer({ structuredContent: { ok: true, data: {} } }),
    answer({ structuredContent: { ok: true, data: null } }),
    answer({ content: [{ type: 'text', text: 'null' }] }),
    answer({ structuredContent: { ok: false, error: { code: 'service_unavailable', message: 'Unavailable.' } } }),
  ]) {
    await assert.rejects(create(async () => new Response(body, { status: 200 })), warning, body);
  }
  // A refused request created nothing, so there is nothing to check.
  await assert.rejects(
    create(async () => Response.json({ error: 'rate_limited' }, { status: 429 })),
    (error: Error) => /Too many requests/.test(error.message) && !warning.test(error.message),
  );
});

test('a stop signal ends a command at once', async (t) => {
  let asked = () => {};
  const { server, configDir } = await setup(t, { before: () => { asked(); return new Promise(() => {}); } });
  const env = {
    PATH: process.env['PATH'], HOME: configDir, PARSELY_DISABLE_KEYCHAIN: '1',
    PARSELY_API_KEY: API_KEY, PARSELY_API_URL: server.baseUrl,
  };
  for (const [signal, expected] of [['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const child = spawn(process.execPath, ['--import', 'tsx', cliPath, 'folders'], { cwd: path.dirname(cliPath), env });
    const exited = new Promise((resolve) => { child.once('exit', resolve); });
    await waiting;
    child.kill(signal);
    assert.equal(await exited, expected);
  }
});

test('the installed command passes these outcomes on as exit codes, with errors on stderr', async (t) => {
  const { server, configDir } = await setup(t, { access: 'cookbook-read' });
  const { recipeId } = server.addRecipe({ title: 'Soup' });
  const env = {
    PATH: process.env['PATH'], HOME: configDir, PARSELY_DISABLE_KEYCHAIN: '1',
    PARSELY_API_KEY: API_KEY, PARSELY_API_URL: server.baseUrl,
  };

  await Promise.all(([
    [['folders', '--json'], 0],
    [['remove', recipeId], 2],
    [['remove', recipeId, '--yes'], 3],
    [['get', 'rec_404'], 4],
  ] as Array<[string[], number]>).map(([args, expected]) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [tsxPath, cliPath, ...args], { cwd: configDir, env });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(code, expected, `${args.join(' ')}: ${err}`);
        assert.equal(out === '', expected !== 0);
        assert.equal(err === '', expected === 0);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end('y\n');
  })));
  assert.equal(server.recipes.size, 1);
});

test('commands that only talk to Parsely do not load the UI or the page reader', async (t) => {
  const { server, configDir } = await setup(t);
  const { recipeId } = server.addRecipe({ title: 'Soup' });
  const env = {
    PATH: process.env['PATH'], HOME: configDir, PARSELY_DISABLE_KEYCHAIN: '1',
    PARSELY_API_KEY: API_KEY, PARSELY_API_URL: server.baseUrl,
  };
  const refuse = new URL('./support/refuse-heavy-modules.mjs', import.meta.url).href;
  await Promise.all([['--version'], ['status'], ['list'], ['search', 'soup'], ['get', recipeId]].map(async (args) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', refuse, cliPath, ...args], {
      cwd: path.dirname(cliPath), env, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    const code = await new Promise((resolve) => { child.once('close', resolve); });
    assert.equal(code, 0, `${args.join(' ')}: ${err}`);
  }));
});
