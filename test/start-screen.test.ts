import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import chalk from 'chalk';
import { render } from 'ink';
import { createElement } from 'react';
import { App, type AppProps } from '../src/app.js';
import { ScrapeError, type Recipe } from '../src/services/scraper.js';
import { startFakeMcpServer } from './support/fake-mcp-server.js';

const API_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;
const [UP, DOWN, ENTER, ESC, CTRL_L, CTRL_C] = ['\u001B[A', '\u001B[B', '\r', '\u001B', '\u000C', '\u0003'];

/** The app on a pretend terminal, against an in-memory cookbook. */
async function startApp(t: TestContext, { signedIn = true, envKey, before: beforeAnswer, parse, props = {} }: {
  signedIn?: boolean; envKey?: string; before?: (tool: string) => Promise<number | void>; props?: AppProps;
  parse?: (url: string) => [status: number, body: object];
} = {}) {
  const server = await startFakeMcpServer({ apiKey: API_KEY, before: beforeAnswer, parse });
  server.addRecipe({ title: 'Banana bread', ingredients: ['3 bananas'] });
  server.addRecipe({ title: 'Miso salmon', ingredients: ['1 tbsp miso', '2 cloves garlic'], instructions: ['Broil the salmon.', ...Array.from({ length: 40 }, (_, index) => `Rest ${index}.`)] });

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
  let onFrame: (() => void) | undefined;
  stdout.on('data', (chunk) => {
    // With `debug`, every write is one whole frame.
    screen = String(chunk).replace(/\u001B\[[\d;]*m/g, '');
    history += screen;
    onFrame?.();
  });
  const app = render(createElement(App, props), {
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
    /** Presses a key in the same moment that a screen is drawn. */
    pressOnSight: (text: RegExp, key: string) => new Promise<void>((resolve) => {
      onFrame = () => {
        if (!text.test(screen)) return;
        onFrame = undefined;
        stdin.write(key);
        resolve();
      };
      onFrame();
    }),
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
  await see(/Parsely rejected this key\. Copy all of it/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await press('\u0015', API_KEY, ENTER);
  await see(/Signed in[^]*Recent[^]*Miso salmon/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'parsely', 'credentials.json'), 'utf8')).apiKey, API_KEY);
  assert.doesNotMatch(history(), /parsely_mcp_v1/);
});

test('keys count from the moment a screen is drawn', async (t) => {
  const { pressOnSight, see } = await startApp(t, { signedIn: false });
  await pressOnSight(/Not signed in/, CTRL_L);
  await pressOnSight(/Sign in to your cookbook/, API_KEY);
  await pressOnSight(/•{8}/, ENTER);
  await pressOnSight(/Miso salmon/, ENTER);
  await see(/Broil the salmon/);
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
  await see(/Not signed in[^]*Parsely rejected the key in PARSELY_API_KEY/);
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

/** A promise to settle by hand. */
function later<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onDone, onError) => { resolve = onDone; reject = onError; });
  return { promise, resolve, reject };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const soup: Recipe = {
  name: 'Soup', prepTime: 0, cookTime: 0, totalTime: 0, servings: 2,
  recipeIngredient: ['1 leek'], recipeInstructions: ['Simmer.'], source: 'browser',
};

test('going back while a key is checked does not sign in', async (t) => {
  const check = later();
  const { dir, press, see, screen } = await startApp(t, {
    signedIn: false, before: async (tool) => { if (tool === 'parsely_connection_status') await check.promise; },
  });
  await see(/Not signed in/);
  await press(CTRL_L, API_KEY, ENTER);
  await see(/Checking the key/);
  await press(ESC);
  await see(/Sign in to see/);
  check.resolve();
  await pause(150);
  assert.match(screen(), /Not signed in/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a typed link survives signing in, and a cleared one stays away', async (t) => {
  const { press, see, screen } = await startApp(t, { signedIn: false });
  await see(/Not signed in/);
  await press('missing.md', ENTER);
  await see(/Could not get this recipe/);
  await press(ESC, ESC, CTRL_L);
  await see(/Sign in to your cookbook/);
  await press(ESC);
  await see(/Paste a recipe link/);
  assert.doesNotMatch(screen(), /missing/);
  await press('soup.md', CTRL_L, ESC);
  await see(/Get recipe from soup\.md/);
});

test('a save that ends after going back adds the recipe to the list and leaves other recipes alone', async (t) => {
  const save = later<{ isPrivate: boolean }>();
  const { server, press, see, screen } = await startApp(t, { props: { initialRecipe: soup, onSaveRecipe: () => save.promise } });
  await see(/1 leek/);
  await press('s');
  await see(/Saving to Parsely/);
  await press(ESC);
  await see(/Recent[^]*Miso salmon/);
  await press(ENTER);
  await see(/Broil the salmon/);
  save.resolve({ isPrivate: false });
  await pause(50);
  assert.doesNotMatch(screen(), /Saved to your/);
  server.addRecipe({ title: 'Soup' });
  await press(ESC);
  await see(/Recent[^]*Soup[^]*Miso salmon/);
});

test('a save that fails after going back is reported on the start screen', async (t) => {
  const save = later<{ isPrivate: boolean }>();
  const { press, see } = await startApp(t, { props: { initialRecipe: soup, onSaveRecipe: () => save.promise } });
  await see(/1 leek/);
  await press('s', ESC);
  await see(/Recent/);
  save.reject(new Error('Your cookbook is full.'));
  await see(/Soup was not saved\. Your cookbook is full\./);
});

test('a list that did not load can be asked for again, and does not spoil searches', async (t) => {
  let down = true;
  const { press, see } = await startApp(t, { before: async (tool) => (down && tool === 'parsely_list_recipes' ? 503 : undefined) });
  await see(/temporarily unavailable[^]*enter try again/);
  await press(...'zzz');
  await see(/Nothing saved matches "zzz"/);
  await press(ESC);
  await see(/temporarily unavailable/);
  down = false;
  await press(ENTER);
  await see(/Recent[^]*Miso salmon/);
});

test('a key that stops working while the app is open can be replaced', async (t) => {
  let status: number | undefined;
  const { press, see } = await startApp(t, { before: async () => status });
  await see(/Miso salmon/);
  status = 401;
  await press(ENTER);
  await see(/rejected this API key/);
  await press(ESC);
  await see(/Not signed in[^]*ctrl\+l sign in/);
});

test('a search is sent once, also after a recipe was opened, and never when it is too long', async (t) => {
  const { server, press, see } = await startApp(t);
  await see(/Miso salmon/);
  await press('garlic');
  await see(/In your cookbook[^]*Miso salmon/);
  await press(ENTER);
  await see(/Broil/);
  await press(ESC, 'garlic');
  await see(/In your cookbook[^]*Miso salmon/);
  await press(ESC, '1 cup flour and 2 eggs '.repeat(12));
  await see(/too long to search for/);
  await pause(400);
  assert.equal(server.calls.filter((name) => name === 'parsely_search_recipes').length, 1);
});

test('a key given as a recipe is not printed', async (t) => {
  const { see, history } = await startApp(t, { signedIn: false, props: { initialUrl: API_KEY } });
  await see(/Could not get this recipe/);
  assert.doesNotMatch(history(), /parsely_mcp_v1_c/);
});

test('scrolling, changing the colors, cancelling, and trying again work from the keyboard', async (t) => {
  // The colors can only be changed in a terminal that has them.
  const { level } = chalk;
  chalk.level = 3;
  t.after(() => { chalk.level = level; });
  let hold: Promise<void> | undefined;
  let status: number | undefined;
  const { press, see, screen } = await startApp(t, {
    before: async (tool) => {
      if (tool !== 'parsely_get_recipe') return undefined;
      await hold;
      return status;
    },
  });
  await see(/Miso salmon[^]*ctrl\+t dark/);
  await press('\u0014');
  await see(/ctrl\+t light/);
  await press(ENTER);
  await see(/Broil/);
  await press(DOWN, DOWN, DOWN);
  await see(/Rest 0\./);
  assert.doesNotMatch(screen(), /Broil/);
  await press(...'      ');
  await see(/Rest 39\./);
  await press(ESC);
  await see(/Recent/);

  const held = later();
  hold = held.promise;
  await press(ENTER);
  await see(/Opening Miso salmon/);
  await press(ESC);
  await see(/Recent/);
  held.resolve();
  await pause(50);
  assert.match(screen(), /Recent/);

  status = 503;
  await press(ENTER);
  await see(/temporarily unavailable[^]*enter try again/);
  status = undefined;
  await press(ENTER);
  await see(/Broil/);
});

const readNothing = async () => { throw new ScrapeError('No recipe data was found on this page.', 'no-recipe'); };

test('a page without a recipe says so, and does not ask a signed-in person to sign in', async (t) => {
  const { press, see, screen } = await startApp(t, {
    props: { scrapeLocalUrl: readNothing },
    parse: () => [422, { error: 'This page does not appear to be a standalone recipe.' }],
  });
  await see(/Signed in/);
  await press('https://restaurant.example.com/menu/soup', ENTER);
  await see(/Could not get this recipe[^]*standalone recipe[^]*one full recipe/);
  assert.doesNotMatch(screen(), /Sign in|Chrome/);
});

test('a signed-out person without Chrome is told once what could help, in terms of this screen', async (t) => {
  const { press, see, screen } = await startApp(t, {
    signedIn: false,
    props: { scrapeLocalUrl: async () => { throw new ScrapeError('No recipe data was found on this page.', 'no-recipe', { chromeMissing: true }); } },
  });
  await see(/Not signed in/);
  await press('https://restaurant.example.com/menu/soup', ENTER);
  await see(/No recipe data was found on this page\.[^]*Install Chrome[^]*ctrl\+l/);
  assert.doesNotMatch(screen(), /parsely login|was not found on this computer/);
});

test('too many recipes at once shows what the server says, without tips', async (t) => {
  const { press, see, screen } = await startApp(t, {
    props: { scrapeLocalUrl: readNothing },
    parse: () => [429, { error: 'Too many recipes. Try again in 10 minutes.' }],
  });
  await see(/Signed in/);
  await press('https://kitchen.example.com/soup', ENTER);
  await see(/Try again in 10 minutes/);
  assert.doesNotMatch(screen(), /\u2022/);
});
