import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { App, type AppProps } from '../../src/app.js';
import { saveCredentials } from '../../src/services/credentials.js';
import type { Recipe } from '../../src/services/scraper.js';
import { createKeyReader } from '../../src/utils/terminal.js';
import { startFakeMcpServer } from './fake-mcp-server.js';

type ServerOptions = Parameters<typeof startFakeMcpServer>[0];

export const API_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;
export const [UP, DOWN, ENTER, ESC, CTRL_L, CTRL_C] = ['\u001B[A', '\u001B[B', '\r', '\u001B', '\u000C', '\u0003'];

/** The app on a pretend terminal, against an in-memory cookbook. */
export async function startApp(t: TestContext, { signedIn = true, envKey, storedKey = false, before: beforeAnswer, parse, access, columns = 96, props = {} }: {
  signedIn?: boolean; envKey?: string; storedKey?: boolean; before?: (tool: string) => Promise<number | void>; props?: AppProps;
  parse?: ServerOptions['parse']; access?: ServerOptions['access']; columns?: number;
} = {}) {
  const server = await startFakeMcpServer({ apiKey: API_KEY, before: beforeAnswer, parse, access });
  server.addRecipe({ title: 'Banana bread', ingredients: ['3 bananas'] });
  server.addRecipe({ title: 'Miso salmon', ingredients: ['1 tbsp miso', '2 cloves garlic'], instructions: ['Broil the salmon.', ...Array.from({ length: 40 }, (_, index) => `Rest ${index}.`)] });

  // The UI reads its login from the environment. Keep it away from the real one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-start-'));
  const env: Record<string, string> = { PARSELY_API_URL: server.baseUrl, PARSELY_DISABLE_KEYCHAIN: '1', XDG_CONFIG_HOME: dir, PARSELY_THEME: 'light' };
  const before = { ...process.env };
  delete process.env['PARSELY_API_KEY'];
  Object.assign(process.env, env, !storedKey && (signedIn || envKey) ? { PARSELY_API_KEY: envKey ?? API_KEY } : {});
  if (storedKey) saveCredentials(API_KEY, server.baseUrl);

  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 27 });
  let screen = '';
  let history = '';
  let onFrame: (() => void) | undefined;
  stdout.on('data', (chunk) => {
    // With `debug`, every write is one whole frame.
    screen = String(chunk).replace(/\u001B\[[\d;]*m/g, '');
    history += screen;
    onFrame?.();
  });
  const app = render(createElement(App, { openPage: async () => assert.fail('opened a page'), ...props }), {
    stdin: createKeyReader(stdin as unknown as NodeJS.ReadStream), stdout: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, debug: true, patchConsole: false,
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

/** A promise to settle by hand. */
export function later<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onDone, onError) => { resolve = onDone; reject = onError; });
  return { promise, resolve, reject };
}

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const soup: Recipe = {
  name: 'Soup', prepTime: 0, cookTime: 0, totalTime: 0, servings: 2,
  recipeIngredient: ['1 leek'], recipeInstructions: ['Simmer.'], source: 'browser',
};
