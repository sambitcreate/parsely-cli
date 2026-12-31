import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runCliCommand } from '../src/cli-commands.js';
import { GUIDE } from '../src/guide.js';
import { saveCredentials } from '../src/services/credentials.js';
import { ScrapeError, type Recipe } from '../src/services/scraper.js';
import { parseCliArgs } from '../src/utils/cli-args.js';
import { describeError, exitCodeForError, ReadingError } from '../src/utils/errors.js';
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

  const cli = async (args: string[], run: { stdin?: string; apiKey?: string | null; here?: Recipe | Error } = {}) => {
    const apiKey = run.apiKey === undefined ? API_KEY : run.apiKey;
    const env = { PARSELY_API_URL: server.baseUrl, ...(apiKey ? { PARSELY_API_KEY: apiKey } : {}) };
    let out = '';
    let err = '';
    const stdout = new PassThrough().on('data', (chunk) => { out += chunk; });
    const stderr = new PassThrough().on('data', (chunk) => { err += chunk; });
    try {
      const { exitCode } = await runCliCommand(parseCommand(args), {
        stdout,
        stderr,
        stdin: Readable.from(run.stdin ? [run.stdin] : []),
        stdinIsTTY: false,
        stdoutIsTTY: false,
        cwd: configDir,
        env,
        credentialOptions: { configDir, keychainBackend: null, env },
        scrapeLocalUrl: async () => {
          if (!run.here || run.here instanceof Error) throw run.here ?? new Error('unexpected link');
          return structuredClone(run.here);
        },
      });
      return { code: exitCode ?? 0, out, err };
    } catch (error) {
      return { code: exitCodeForError(error), out, err: (error as Error).message };
    }
  };
  return { server, cli, configDir };
}

function parseCommand(args: string[]) {
  const command = parseCliArgs(args);
  assert.ok(command.kind !== 'help' && command.kind !== 'version' && command.kind !== 'guide');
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
  const input = JSON.stringify({ ingredients: ['2 onions', 'salt'], title: 'From input', revision });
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

test('edit refuses what reading a link printed, which does not know the saved notes', async (t) => {
  const { server, cli } = await setup(t);
  const here: Recipe = {
    name: 'Soup', prepTime: 0, cookTime: 0, totalTime: 0, servings: 2, recipeIngredient: ['1 leek'], recipeInstructions: ['Boil.'], source: 'browser',
  };
  const read = JSON.parse((await cli(['https://example.com/soup', '--json'], { here })).out);
  server.recipes.get(read.recipeId)!.personalNotes = 'Less salt';
  const edited = await cli(['edit', read.recipeId, '--input', '-', '--json'], { stdin: JSON.stringify({ ...read, title: 'Leek soup' }) });
  assert.equal(edited.code, 2);
  assert.match(edited.err, new RegExp(`parsely get ${read.recipeId} --json`));
  assert.equal(server.recipes.get(read.recipeId)?.personalNotes, 'Less salt');
  assert.equal(server.recipes.get(read.recipeId)?.title, 'Soup');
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

  // A program reads JSON, and cannot answer.
  for (const args of [['remove', recipeId, '--json'], ['folders', 'delete', 'dinner', '--json']]) {
    const { run, asked } = answer(args, 'y');
    await assert.rejects(run, /Add --yes/);
    assert.equal(asked(), '');
  }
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
  assert.match(loggedOut.err, /You are not signed in\. Run `parsely login`/);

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
  fs.writeFileSync(path.join(configDir, 'typo.json'), JSON.stringify({ title: 'T', titel: 'T', ingredients: [], instructions: [] }));
  fs.writeFileSync(path.join(configDir, 'recipe.json'), JSON.stringify({ title: 'T', ingredients: 'flour', steps: [] }));

  const complete = ['create', '--title', 'T', '--ingredient', 'i', '--step', 's'];
  for (const [args, message] of [
    [['create', '--title', 'T', '--ingredient', 'i'], /--step is required/],
    [['create', '--input', 'recipe.json'], /ingredients .*expected array.*"steps"/],
    [['create', '--title', 'T', '--ingredient', 'i', '--step', 's', '--personal-notes', 'n'], /--personal-notes does not apply to `parsely create`/],
    [['edit', recipeId, '--prep-time', '5'], /--prep-time does not apply to `parsely edit`/],
    [['create', '--input', 'nowhere.json'], /Could not read --input nowhere\.json/],
    [['create', '--input', 'typo.json'], /"titel"/],
    [['edit', recipeId], /Nothing to change/],
    [['edit', recipeId, '--servings', 'four'], /--servings/],
    [['edit', recipeId, '--title', 'T', '--output', 'x.json'], /--output/],
    [['move', recipeId], /--no-folder/],
    [['list', '--title', 'T'], /--title does not apply to `parsely list`/],
    [['folders', 'create', 'Week', 'night'], /^Usage: parsely folders\n/],
    [['folders', 'remove', 'Dinner'], /Usage/],
    [['remove', recipeId, '--folder', 'Dinner'], /--folder does not apply/],
    [[...complete, '--folder='], /Missing value after --folder/],
    [['list', '--cursor='], /Missing value after --cursor/],
    [[...complete, '--no-folder'], /--no-folder does not apply/],
    [[...complete, '--yes'], /--yes does not apply/],
    [[...complete, '--limit', '3'], /--limit does not apply/],
    [[...complete, '--save'], /--save does not apply/],
    [[...complete, '--favorites'], /--favorites does not apply/],
    [['get', recipeId, 'extra'], /^Usage: parsely get <recipeId>$/],
    [['list', 'Dinner'], /^Usage: parsely list$/],
    [['status', 'extra'], /^Usage/],
    [['logout', 'extra'], /^Usage/],
    [['login', '--json'], /--json does not apply to `parsely login`/],
    [['logout', '--json'], /--json does not apply/],
    [['logout', '--api-url', 'https://example.com'], /--api-url does not apply/],
    [['folders', '--yes'], /--yes only applies to `parsely folders delete`/],
    [['folders', 'create', 'Foo', '--yes'], /--yes only applies/],
    [['folders', 'rename', 'Foo', 'Bar', '--yes'], /--yes only applies/],
    [[''], /link or file is empty/],
    [['  ', '--json'], /link or file is empty/],
    [['--', ''], /link or file is empty/],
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

  const search = await cli(['search', 'x'.repeat(300)]);
  assert.equal(search.code, 1);
  assert.match(search.err, /^Parsely did not accept this input: .*at query$/m);
  const page = await cli(['list', '--cursor', 'bogus']);
  assert.equal(page.code, 1);
  assert.match(page.err, /--cursor[^]*without it/);
  const badServer = await runCliCommand(parseCommand(['status']), {
    stdout: new PassThrough(), env: { PARSELY_API_URL: 'http://parsely.us' },
    credentialOptions: { configDir, keychainBackend: null, env: {} },
  }).catch(exitCodeForError);
  assert.equal(badServer, 2);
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

  // Taking this page apart needs far longer than the test.
  const file = path.join(configDir, 'deep.html');
  fs.writeFileSync(file, `<title>Deep</title>${'<ul><li>'.repeat(200_000)}`);
  const child = spawn(process.execPath, ['--import', 'tsx', cliPath, file, '--no-save'], { cwd: path.dirname(cliPath), env });
  const exited = new Promise((resolve) => { child.once('exit', resolve); });
  await new Promise((resolve) => { setTimeout(resolve, 2_500); });
  child.kill('SIGTERM');
  const slow = setTimeout(() => child.kill('SIGKILL'), 3_000);
  assert.equal(await exited, 143);
  clearTimeout(slow);
});

/** Runs the installed command, as a script would. */
async function runInstalled(args: string[], { cwd, env = {} }: { cwd: string; env?: NodeJS.ProcessEnv }) {
  const child = spawn(process.execPath, [tsxPath, cliPath, ...args], {
    cwd,
    env: { PATH: process.env['PATH'], HOME: cwd, XDG_CONFIG_HOME: cwd, PARSELY_DISABLE_KEYCHAIN: '1', ...env },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  child.stdin.end('y\n');
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { code, out, err };
}

test('the installed command tells scripts what went wrong with an exit code, a sentence, or JSON', async (t) => {
  const { server, configDir: cwd } = await setup(t, { access: 'cookbook-read', allowance: 0 });
  const { recipeId } = server.addRecipe({ title: 'Soup' });
  fs.writeFileSync(path.join(cwd, 'notes.txt'), '# Soup');
  const env = { PARSELY_API_KEY: API_KEY, PARSELY_API_URL: server.baseUrl };

  const fine = await runInstalled(['folders', '--json'], { cwd, env });
  assert.deepEqual(fine, { code: 0, out: '{\n  "folders": []\n}\n', err: '' });
  const sentence = await runInstalled(['get', 'rec_404'], { cwd, env });
  assert.deepEqual([sentence.code, sentence.out], [4, '']);
  assert.match(sentence.err, /^No recipe with the ID "rec_404"/);

  await Promise.all(([
    [['remove', recipeId, '--json'], { code: 'usage', exitCode: 2 }],
    [['--json', 'folder'], { code: 'usage', exitCode: 2 }],
    [['list', '--json', '--bogus'], { code: 'usage', exitCode: 2 }],
    [['list', '--json'], { code: 'not_signed_in', exitCode: 3 }, {}],
    [['list', '--json'], { code: 'key_rejected', exitCode: 3 }, { ...env, PARSELY_API_KEY: API_KEY.replaceAll('d', 'e') }],
    [['remove', recipeId, '--yes', '--json'], { code: 'read_only', exitCode: 3 }],
    [['get', 'rec_404', '--json'], { code: 'not_found', exitCode: 4 }],
    [['notes.txt', '--no-save', '--json'], { code: 'rate_limited', exitCode: 6, retryAfterSeconds: 900 }],
    [['list', '--json'], { code: 'unavailable', exitCode: 6 }, { ...env, PARSELY_API_URL: 'http://127.0.0.1:9' }],
    [['nowhere.txt', '--json'], { code: 'error', exitCode: 1 }],
  ] as Array<[string[], object, NodeJS.ProcessEnv?]>).map(async ([args, expected, ownEnv = env]) => {
    const { code, out, err } = await runInstalled(args, { cwd, env: ownEnv });
    assert.equal(out, '');
    assert.match(err, /^[^\n]+\n$/, 'one line');
    const { message, ...error } = JSON.parse(err).error;
    assert.deepEqual(error, expected, args.join(' '));
    assert.equal(code, error.exitCode);
    assert.ok(message.length > 10);
  }));
  assert.equal(server.recipes.size, 1);
});

test('without a link or a file it ends at once, also when stdin stays open', async (t) => {
  const { configDir } = await setup(t);
  const child = spawn(process.execPath, ['--import', 'tsx', cliPath, '--json'], {
    cwd: path.dirname(cliPath), env: { PATH: process.env['PATH'], HOME: configDir, PARSELY_DISABLE_KEYCHAIN: '1' },
  });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const giveUp = setTimeout(() => child.kill('SIGKILL'), 10_000);
  const code = await new Promise((resolve) => { child.once('close', resolve); });
  clearTimeout(giveUp);
  assert.equal(code, 2);
  assert.match(JSON.parse(err).error.message, /Give a recipe link or file, or "-" for stdin/);
});

test('a page without a recipe has its own error code', () => {
  const cause = new ScrapeError('No recipe data was found on this page.', 'no-recipe');
  const { code, exitCode } = describeError(new ReadingError(cause.message, { noRecipe: true }, cause));
  assert.deepEqual({ code, exitCode }, { code: 'no_recipe', exitCode: 1 });
});

test('login in a terminal opens the page for keys, names the server, and tells what the key can do', async (t) => {
  const expiresAt = Date.now() + 2 * 86_400_000 - 60_000;
  const { server, configDir } = await setup(t, { access: 'cookbook-read', expiresAt });
  const env = { PARSELY_API_URL: server.baseUrl };
  const login = async (args: string[], { terminal = true } = {}) => {
    const opened: string[] = [];
    let asked = '';
    let out = '';
    const stdin = new PassThrough();
    await runCliCommand(parseCommand(['login', ...args]), {
      stdin,
      stdout: new PassThrough().on('data', (chunk) => { out += chunk; }),
      stderr: new PassThrough().on('data', (chunk) => {
        asked += chunk;
        if (asked.includes('Paste your API key') && !stdin.writableEnded) stdin.end(`${API_KEY}\n`);
      }),
      ...(terminal ? {} : { stdin: Readable.from([`${API_KEY}\n`]) }),
      stdinIsTTY: terminal,
      env,
      credentialOptions: { configDir, keychainBackend: null, env },
      openUrl: async (url) => { opened.push(url); return false; },
    });
    return { opened, asked, out };
  };
  const keysPage = `${server.baseUrl}/settings/api-keys`;

  const first = await login([]);
  assert.deepEqual(first.opened, [keysPage]);
  assert.match(first.asked, new RegExp(`Signing in to ${server.baseUrl}[^]*${keysPage}[^]*Full access[^]*Paste your API key for 127\\.0\\.0\\.1:\\d+: `));
  assert.ok(!first.asked.includes(API_KEY) && !first.out.includes(API_KEY));
  const date = new Date(expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  assert.match(first.out, new RegExp(`Access:  read only\\. [^]*Full access[^]*Expires: ${date} \\(in 2 days\\)`));

  const quiet = await login(['--no-browser']);
  assert.deepEqual(quiet.opened, []);
  assert.ok(quiet.asked.includes(keysPage));
  const piped = await login([], { terminal: false });
  assert.deepEqual([piped.opened, piped.asked], [[], '']);

  const status = async (...args: string[]) => {
    let out = '';
    await runCliCommand(parseCommand(['status', ...args]), {
      stdout: new PassThrough().on('data', (chunk) => { out += chunk; }), env, credentialOptions: { configDir, keychainBackend: null, env },
    });
    return out;
  };
  assert.match(await status(), /Access:  read only[^]*\(in 2 days\)/);
  const { maskedKey, ...json } = JSON.parse(await status('--json'));
  assert.deepEqual(json, {
    authenticated: true, source: 'file', apiUrl: server.baseUrl, access: 'read_only', expiresAt: new Date(expiresAt).toISOString(),
  });
  assert.ok(!API_KEY.includes(maskedKey));
});

test('status says when a key has full access and no end', async (t) => {
  const { cli } = await setup(t);
  const { access, expiresAt } = JSON.parse((await cli(['status', '--json'])).out);
  assert.deepEqual({ access, expiresAt }, { access: 'full', expiresAt: null });
  const text = (await cli(['status'])).out;
  assert.match(text, /Access:  full\n/);
  assert.doesNotMatch(text, /Expires/);
});

test('an ID that is not in the cookbook is not found, whatever it looks like', async (t) => {
  const { cli } = await setup(t);
  for (const id of ['rec_999', 'nonsense', 'https://example.com/soup', 'x'.repeat(300)]) {
    for (const args of [['get', id], ['remove', id, '--yes'], ['move', id, '--no-folder'], ['favorite', id], ['pin', id]]) {
      const missing = await cli([...args, '--json']);
      assert.equal(missing.code, 4, args.join(' '));
      assert.equal(missing.err, `No recipe with the ID "${id}" in your cookbook. Find IDs with \`parsely list\` or \`parsely search\`.`);
    }
  }
});

test('favorite and pin set and take away a mark', async (t) => {
  const { server, cli } = await setup(t);
  const { recipeId } = server.addRecipe({ title: 'Soup' });
  const marks = () => {
    const { isFavorite, isPinned } = server.recipes.get(recipeId)!;
    return { isFavorite, isPinned };
  };

  assert.deepEqual(JSON.parse((await cli(['favorite', recipeId, '--json'])).out), {
    recipeId, folderId: null, isFavorite: true, isPinned: false, changed: true,
  });
  assert.equal(JSON.parse((await cli(['favorite', recipeId, '--json'])).out).changed, false);
  assert.match((await cli(['pin', recipeId])).out, /is now pinned/);
  assert.deepEqual(marks(), { isFavorite: true, isPinned: true });
  assert.equal(JSON.parse((await cli(['list', '--pinned', '--json'])).out).recipes[0].recipeId, recipeId);

  assert.equal(JSON.parse((await cli(['favorite', recipeId, '--off', '--json'])).out).isFavorite, false);
  assert.match((await cli(['pin', recipeId, '--off'])).out, /is no longer pinned/);
  assert.deepEqual(marks(), { isFavorite: false, isPinned: false });
});

/** Every field has a value, so a copy that loses one shows. */
const cake = {
  title: 'Cake', description: 'Moist.', servings: 8, prepTimeMinutes: 10, cookTimeMinutes: 40, totalTimeMinutes: 50,
  ingredients: ['1 cup flour', '1 cup sugar', '2 cups cream'], instructions: ['Mix.', 'Whip.'], tags: ['sweet'],
  marks: { '1 cup flour': { section: 'Dough', checked: true }, '1 cup sugar': { section: 'Dough' }, '2 cups cream': { section: 'Frosting' }, 'Mix.': { section: 'Dough' }, 'Whip.': { section: 'Frosting' } },
};

test('get prints what the cookbook holds: ticks, marks, and null for what is not known', async (t) => {
  const { server, cli } = await setup(t);
  const { recipeId } = server.addRecipe({ ...cake, isFavorite: true, prepTimeMinutes: null });
  const recipe = JSON.parse((await cli(['get', recipeId, '--json'])).out);
  assert.deepEqual(recipe.ingredients, [
    { text: '1 cup flour', section: 'Dough', checked: true },
    { text: '1 cup sugar', section: 'Dough', checked: false },
    { text: '2 cups cream', section: 'Frosting', checked: false },
  ]);
  assert.deepEqual(recipe.instructions[1], { text: 'Whip.', section: 'Frosting' });
  assert.deepEqual(
    [recipe.isFavorite, recipe.isPinned, recipe.prepTimeMinutes, recipe.cookTimeMinutes, recipe.sourceUrl, recipe.createdAt],
    [true, false, null, 40, null, '1970-01-01T00:00:00.001Z'],
  );
});

test('every command prints a recipe with the same fields, and lists print some of them', async (t) => {
  const { server, cli } = await setup(t);
  const { recipeId } = server.addRecipe(cake);
  const json = async (args: string[], run = {}) => JSON.parse((await cli([...args, '--json'], run)).out);
  const here: Recipe = {
    name: 'Pie', prepTime: 0, cookTime: 45, totalTime: 0, servings: 0,
    recipeIngredient: ['1 apple'], recipeInstructions: ['Bake.'], source: 'browser',
  };

  const recipe = await json(['get', recipeId]);
  const fields = Object.keys(recipe).sort();
  const link = await json(['https://example.com/pie'], { here });
  assert.deepEqual(Object.keys(link).sort(), fields);
  assert.deepEqual([link.prepTimeMinutes, link.cookTimeMinutes, link.servings, link.sourceUrl], [null, 45, null, 'https://example.com/pie']);
  assert.deepEqual(Object.keys(await json(['create', '--title', 'T', '--ingredient', 'i', '--step', 's'])).sort(), fields);
  const { changed, ...edited } = await json(['edit', recipeId, '--title', 'T']);
  assert.equal(changed, true);
  assert.deepEqual(Object.keys(edited).sort(), fields);

  const row = (await json(['search', 'sugar'])).recipes[0];
  assert.deepEqual(row, Object.fromEntries(Object.keys(row).map((field) => [field, edited[field]])));
  assert.deepEqual(row, (await json(['list'])).recipes.find((item: { recipeId: string }) => item.recipeId === recipeId));

  // The guide shows part of the same form.
  const examples = GUIDE.slice(GUIDE.indexOf('\nJSON\n'));
  const shown = JSON.parse(/\{"recipeId"[^]*?\n(?=list:)/.exec(examples)![0]);
  for (const [field, value] of Object.entries(shown)) assert.ok(field in recipe, `${field} ${value}`);
  assert.deepEqual(Object.keys(shown.ingredients[0]), Object.keys(recipe.ingredients[0]));
});

test('what get prints can be given back to create and edit as it is', async (t) => {
  const { server, cli } = await setup(t);
  const folderId = server.addFolder('Baking');
  for (const original of [
    server.addRecipe({ ...cake, folderId }),
    server.addRecipe({ title: 'Toast', ingredients: ['bread'], instructions: ['Toast.'] }),
  ]) {
    const printed = (await cli(['get', original.recipeId, '--json'])).out;

    const unchanged = await cli(['edit', original.recipeId, '--input', '-', '--json'], { stdin: printed });
    assert.equal(unchanged.code, 0, unchanged.err);
    assert.equal(JSON.parse(unchanged.out).changed, false);
    assert.equal(server.recipes.get(original.recipeId)!.version, 1);

    const copied = await cli(['create', '--input', '-', '--json'], { stdin: `\uFEFF${printed}` });
    assert.equal(copied.code, 0, copied.err);
    const { recipeId, version: _version, marks: _marks, ...copy } = server.recipes.get(JSON.parse(copied.out).recipeId)!;
    const { recipeId: originalId, version: _v, marks: _m, ...expected } = original;
    assert.notEqual(recipeId, originalId);
    assert.deepEqual(copy, expected);
  }
});

test('an edit of what get printed changes only that, keeps sections, and says what it cannot do', async (t) => {
  const { server, cli } = await setup(t);
  const { recipeId } = server.addRecipe({ ...cake, notes: 'Old' });
  const get = async () => JSON.parse((await cli(['get', recipeId, '--json'])).out);
  const edit = (recipe: object) => cli(['edit', recipeId, '--input', '-', '--json'], { stdin: JSON.stringify(recipe) });

  const renamed = await edit({ ...await get(), title: 'Better cake', notes: null });
  assert.equal(renamed.code, 0, renamed.err);
  assert.equal(renamed.err, '');
  assert.equal(server.recipes.get(recipeId)!.title, 'Better cake');
  assert.equal(server.recipes.get(recipeId)!.notes, '');

  const recipe = await get();
  recipe.ingredients[1].text = '2 cups sugar';
  const changed = await edit(recipe);
  assert.deepEqual(server.recipes.get(recipeId)!.ingredients, ['1 cup flour', '2 cups sugar', '2 cups cream']);
  assert.match(changed.err, /^Some ingredients are now outside a section/);
  assert.deepEqual(JSON.parse(changed.out).warnings, [changed.err.trim()]);

  for (const [change, field] of [
    [{ tags: ['quick'] }, /cannot change tags/], [{ servings: null }, /servings/],
    [{ recipeId: 'rec_other' }, /recipeId/],
  ] as const) {
    const refused = await edit({ ...await get(), title: 'Not this', ...change });
    assert.equal(refused.code, 2);
    assert.match(refused.err, field);
  }
  assert.equal(server.recipes.get(recipeId)!.title, 'Better cake');

  const copied = await cli(['create', '--input', '-', '--json'], {
    stdin: JSON.stringify({ ...await get(), notes: 'Mine', sourceUrl: 'https://example.com' }),
  });
  assert.match(JSON.parse(copied.out).warnings[0], /left out: sourceUrl, notes, sections\.$/);
});

test('an edit still works after the recipe was moved or marked, and a newer version is a conflict', async (t) => {
  const { server, cli } = await setup(t);
  const { recipeId } = server.addRecipe(cake);
  const printed = JSON.parse((await cli(['get', recipeId, '--json'])).out);
  const edit = (change: object) => cli(['edit', recipeId, '--input', '-', '--json'], { stdin: JSON.stringify({ ...printed, ...change }) });
  await cli(['favorite', recipeId]);

  const alone = await edit({});
  assert.equal(alone.code, 2);
  assert.match(alone.err, /cannot change isFavorite[^]*`favorite`/);

  const edited = await edit({ title: 'Better cake' });
  assert.equal(edited.code, 0, edited.err);
  assert.equal(server.recipes.get(recipeId)!.title, 'Better cake');
  assert.equal(server.recipes.get(recipeId)!.isFavorite, true);
  assert.match(JSON.parse(edited.out).warnings[0], /isFavorite[^]*stays as it is/);

  // The revision is old now, which matters more than the other differences.
  const stale = await edit({ title: 'Third cake' });
  assert.equal(stale.code, 5);
  assert.match(stale.err, /changed since you read it/);
  assert.equal(server.recipes.get(recipeId)!.title, 'Better cake');
});

test('search asks for 20 recipes and says when there may be more', async (t) => {
  const { server, cli } = await setup(t);
  for (let count = 0; count < 24; count += 1) server.addRecipe({ title: `Lemon ${count}` });
  server.addRecipe({ title: 'Beef' });

  const many = JSON.parse((await cli(['search', 'lemon', '--json'])).out);
  assert.equal(many.recipes.length, 20);
  assert.equal(many.mayHaveMore, true);
  assert.match((await cli(['search', 'lemon'])).err, /may be more/);
  assert.equal(JSON.parse((await cli(['search', 'beef', '--json'])).out).mayHaveMore, false);
  assert.equal((await cli(['search', 'beef'])).err, '');
});

const pie: Recipe = {
  name: 'Pie', prepTime: 0, cookTime: 0, totalTime: 0, servings: 4,
  recipeIngredient: ['1 apple'], recipeInstructions: ['Bake.'], source: 'browser',
};
const LINK = 'https://example.com/pie';

test('a link is saved when signed in, and says so once', async (t) => {
  const { server, cli } = await setup(t);
  const saved = await cli([LINK, '--json'], { here: pie });
  const recipe = JSON.parse(saved.out);
  assert.equal(server.recipes.get(recipe.recipeId)?.title, 'Pie');
  assert.deepEqual([recipe.saved, recipe.isPrivate, recipe.warnings], [true, true, []]);
  assert.equal(saved.err, `Saved to your cookbook (${recipe.recipeId}).\n`);

  const only = await cli(['https://example.com/other', '--no-save', '--json'], { here: pie });
  const read = JSON.parse(only.out);
  assert.deepEqual([read.saved, read.recipeId, read.isPrivate, read.warnings], [false, null, null, []]);
  assert.equal(only.err, '');
  assert.equal(server.recipes.size, 1);

  const signedOut = await cli([LINK, '--json'], { here: pie, apiKey: null });
  assert.equal(signedOut.code, 0);
  assert.match(signedOut.err, /^Not saved\. You are not signed in\.[^\n]*\n$/);
  assert.deepEqual(JSON.parse(signedOut.out).warnings, [signedOut.err.trim()]);
});

test('a recipe that Parsely read without saving it has no ID', async (t) => {
  const { cli } = await setup(t, {
    parse: (url) => [200, { success: true, autoSaved: false, recipeId: 'rec_public', recipe: { url, title: 'Soup', data: { ingredients: ['1 leek'], instructions: ['Boil.'] } } }],
  });
  const read = await cli([LINK, '--no-save', '--json'], { here: new ScrapeError('Nothing here.', 'no-recipe') });
  assert.equal(JSON.parse(read.out).recipeId, null);
});

test('when only saving fails, that is a warning, or an error if it was asked for', async (t) => {
  const { server, cli } = await setup(t, { access: 'cookbook-read' });
  server.addFolder('Baking');
  const reason = /This key is read only\./;
  const read = await cli([LINK, '--json'], { here: pie });
  assert.equal(read.code, 0);
  assert.match(read.err, /^Not saved\. This key is read only\.[^\n]*\n$/);
  assert.equal(JSON.parse(read.out).saved, false);
  assert.match(JSON.parse(read.out).warnings[0], reason);

  for (const option of [['--save'], ['--folder', 'Baking']]) {
    const failed = await cli([LINK, '--json', ...option], { here: pie });
    assert.equal(failed.code, 3);
    assert.match(failed.err, reason);
    assert.equal(failed.out, '');
  }
});

test('--output writes to a file or to stdout, and never hides that a recipe was saved', async (t) => {
  const { server, cli, configDir } = await setup(t);
  const { recipeId } = server.addRecipe({ title: 'Soup' });
  assert.match((await cli(['get', recipeId, '--output', '-'])).out, /^# Soup/);
  await cli(['get', recipeId, '--output', 'new/soup.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, 'new/soup.json'), 'utf8')).title, 'Soup');
  assert.deepEqual(fs.readdirSync(configDir), ['new']);

  const failed = await cli([LINK, '--output', configDir], { here: pie });
  assert.equal(failed.code, 1);
  assert.match(failed.err, /^Saved to your cookbook \(rec_\d+\)\. Could not write /);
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
