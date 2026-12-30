import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { App } from '../src/app.js';
import { startFakeMcpServer } from './support/fake-mcp-server.js';

const API_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;
const [UP, DOWN, ENTER, ESC, CTRL_L, CTRL_C] = ['\u001B[A', '\u001B[B', '\r', '\u001B', '\u000C', '\u0003'];

/** The app on a pretend terminal, against an in-memory cookbook. */
async function startApp(t: TestContext, { signedIn = true, envKey }: { signedIn?: boolean; envKey?: string } = {}) {
  const server = await startFakeMcpServer({ apiKey: API_KEY });
  server.addRecipe({ title: 'Banana bread', ingredients: ['3 bananas'] });
  server.addRecipe({ title: 'Miso salmon', ingredients: ['1 tbsp miso', '2 cloves garlic'], instructions: ['Broil the salmon.'] });

  // The UI reads its login from the environment. Keep it away from the real one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-start-'));
  const env: Record<string, string> = { PARSELY_API_URL: server.baseUrl, PARSELY_DISABLE_KEYCHAIN: '1', XDG_CONFIG_HOME: dir, PARSELY_THEME: 'light' };
  const before = { ...process.env };
  delete process.env['PARSELY_API_KEY'];
  Object.assign(process.env, env, signedIn || envKey ? { PARSELY_API_KEY: envKey ?? API_KEY } : {});

  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 96, rows: 27 });
  let screen = '';
  let history = '';
  stdout.on('data', (chunk) => {
    // With `debug`, every write is one whole frame.
    screen = String(chunk).replace(/\u001B\[[\d;]*m/g, '');
    history += screen;
  });
  const app = render(createElement(App), {
    stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, debug: true, patchConsole: false,
  });
  t.after(async () => {
    app.unmount();
    for (const name of Object.keys({ ...env, PARSELY_API_KEY: '' })) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return {
    server,
    dir,
    history: () => history,
    screen: () => screen,
    exited: app.waitUntilExit(),
    press: async (...keys: string[]) => {
      for (const key of keys) {
        stdin.write(key);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    },
    see: async (text: RegExp) => {
      for (let waited = 0; !text.test(screen) && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.match(screen, text);
    },
  };
}

test('the start screen lists the newest recipes, opens one, and comes back without asking again', async (t) => {
  const { server, press, see } = await startApp(t);
  await see(/Signed in[^]*Recent[^]*Miso salmon[^]*Banana bread/);
  await press(DOWN, DOWN, UP, DOWN, ENTER);
  await see(/Cookbook \/ Banana bread[^]*3 bananas/);
  await press(ESC);
  await see(/Recent[^]*Miso salmon/);
  assert.deepEqual(server.calls, ['parsely_list_recipes', 'parsely_get_recipe']);
});

test('typing searches the whole cookbook, with one request after a pause', async (t) => {
  const { server, press, see } = await startApp(t);
  await see(/Miso salmon/);
  await press(...'garlic');
  // No title or tag says garlic, so this comes from the server.
  await see(/In your cookbook[^]*Miso salmon/);
  await press(ENTER);
  await see(/Broil the salmon/);
  assert.deepEqual(server.calls, ['parsely_list_recipes', 'parsely_search_recipes', 'parsely_get_recipe']);
});

test('signing in on the start screen stores a working key and shows the cookbook', async (t) => {
  const { dir, press, see, history } = await startApp(t, { signedIn: false });
  await see(/Not signed in[^]*ctrl\+l sign in/);
  await press(CTRL_L);
  await see(/Sign in to your cookbook/);
  const wrong = `parsely_mcp_v1_${'e'.repeat(16)}_${'f'.repeat(43)}`;
  await press(wrong, ENTER);
  await see(/Parsely rejected this API key/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await press('\u0015', API_KEY, ENTER);
  await see(/Signed in[^]*Recent[^]*Miso salmon/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'parsely', 'credentials.json'), 'utf8')).apiKey, API_KEY);
  assert.doesNotMatch(history(), /parsely_mcp_v1/);
});

test('a key pasted into the start screen signs in, and is neither shown nor searched for', async (t) => {
  const { server, press, see, history } = await startApp(t, { signedIn: false });
  await see(/Not signed in/);
  await press(API_KEY);
  await see(/Sign in with this key/);
  await press(ENTER);
  await see(/Signed in[^]*Miso salmon/);
  assert.doesNotMatch(history(), /parsely_mcp_v1/);
  assert.equal(server.calls.includes('parsely_search_recipes'), false);
});

test('a rejected PARSELY_API_KEY is explained, because a saved key would not be used', async (t) => {
  const { dir, press, see } = await startApp(t, { envKey: `parsely_mcp_v1_${'e'.repeat(16)}_${'f'.repeat(43)}` });
  await see(/Not signed in[^]*Parsely rejected this API key/);
  await press(CTRL_L, API_KEY, ENTER);
  await see(/PARSELY_API_KEY is set in your shell/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a recipe that cannot be read keeps the typed link for another try', async (t) => {
  const { press, see } = await startApp(t);
  await see(/Miso salmon/);
  await press('missing-recipe.md', ENTER);
  await see(/Could not get this recipe[^]*Local file not found[^]*enter try again/);
  await press(ESC);
  await see(/missing-recipe\.md[^]*Get recipe from missing-recipe\.md/);
});

test('Ctrl+C quits even when it arrives together with other keys', async (t) => {
  const { press, see, exited } = await startApp(t);
  await see(/Miso salmon/);
  await press(`x${CTRL_C}`);
  await exited;
});
