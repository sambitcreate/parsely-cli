import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ENTER_ALT_SCREEN, EXIT_ALT_SCREEN } from '../src/cli-runtime.js';
import { startFakeMcpServer } from './support/fake-mcp-server.js';
import { API_KEY, later } from './support/start-app.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliPath = fileURLToPath(new URL('../src/cli.tsx', import.meta.url));

const ptyPath = fileURLToPath(new URL('./support/pty.py', import.meta.url));

// Node cannot open a pseudo terminal. Unlike script(1), Python's does not need a real one around it.
const skip = spawnSync('python3', ['-I', '-c', 'import pty']).status !== 0 && 'needs python3 with pty';

/** Run the CLI with a pseudo terminal as its screen and, unless redirected, its keyboard. */
function startInTerminal(t: TestContext, args: string, extraEnv: Record<string, string> = {}) {
  // One process from the shell to the CLI, so its id is the one to send signals to.
  const command = `echo "pid=$$"; exec "${process.execPath}" --import tsx "${cliPath}" ${args}`;
  // Keep the start screen away from a real login and the real server.
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-pty-'));
  const { PARSELY_API_KEY: _key, ...env } = process.env;
  const child = spawn('python3', ['-I', ptyPath, '24', '80', 'sh', '-c', command], {
    cwd: repoRoot,
    env: {
      // Where tests run by themselves, the UI would not open.
      ...env, CI: 'false', PARSELY_DISPLAY_PALETTE: '0', PARSELY_SYNC_OUTPUT: '0', PARSELY_DISABLE_KEYCHAIN: '1',
      PARSELY_API_URL: 'http://127.0.0.1:9', XDG_CONFIG_HOME: configDir, ...extraEnv,
    },
  });
  t.after(() => {
    child.kill('SIGKILL');
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  let output = '';
  let onOutput = () => {};
  child.stdout.on('data', (chunk) => {
    output += chunk;
    onOutput();
  });
  const exitCode = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return {
    exitCode,
    output: () => output,
    press: (key: string) => child.stdin.write(key),
    see: (text: string) => new Promise<void>((resolve) => {
      onOutput = () => { if (output.includes(text)) resolve(); };
      onOutput();
    }),
  };
}

test('the UI opens in the alternate screen and Ctrl+C restores the terminal', { skip, timeout: 20_000 }, async (t) => {
  const cli = startInTerminal(t, '');
  await cli.see(ENTER_ALT_SCREEN);
  // Until Ink takes over the keyboard, just after its first frame, Ctrl+C is a plain interrupt.
  await cli.see('\u001B[?25l');
  await delay(1000);
  cli.press('\u0003');
  assert.equal(await cli.exitCode, 0);
  assert.equal(cli.output().includes(EXIT_ALT_SCREEN), true);
});

test('a signal while the UI is open restores the terminal', { skip, timeout: 20_000 }, async (t) => {
  const cli = startInTerminal(t, '');
  await cli.see(ENTER_ALT_SCREEN);
  process.kill(Number(/pid=(\d+)/.exec(cli.output())![1]), 'SIGTERM');
  assert.equal(await cli.exitCode, 143);
  assert.equal(cli.output().includes(EXIT_ALT_SCREEN), true);
});

test('the UI does not open on a terminal without a keyboard', { skip, timeout: 20_000 }, async (t) => {
  const cli = startInTerminal(t, 'no-such-recipe.txt </dev/null');
  assert.equal(await cli.exitCode, 1);
  assert.match(cli.output(), /Local file not found/);
  assert.equal(cli.output().includes(ENTER_ALT_SCREEN), false);
});

/** The app with a recipe on screen, while the server takes its time to save it. */
async function openSoup(t: TestContext, answer?: [status: number, body: object], option = '') {
  const save = later();
  const server = await startFakeMcpServer({ apiKey: API_KEY, parse: async () => { await save.promise; return answer; } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-quit-'));
  t.after(async () => {
    save.resolve();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'soup.html');
  fs.writeFileSync(file, `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Recipe', name: 'Leek soup', recipeIngredient: ['1 leek'], recipeInstructions: ['Simmer.'],
  })}</script>`);
  const cli = startInTerminal(t, `"${file}" ${option}`, { PARSELY_API_URL: server.baseUrl, PARSELY_API_KEY: API_KEY });
  return { cli, server, finish: () => save.resolve(), afterwards: () => cli.output().split(EXIT_ALT_SCREEN)[1] ?? '' };
}

async function startSaving(...args: Parameters<typeof openSoup>) {
  const app = await openSoup(...args);
  await app.cli.see('Saving to your');
  return app;
}

test('quitting during a save waits for it and says how it ended', { skip, timeout: 20_000 }, async (t) => {
  const { cli, server, finish, afterwards } = await startSaving(t);
  cli.press('q');
  await cli.see('Finishing the save');
  finish();
  assert.equal(await cli.exitCode, 0);
  assert.match(afterwards(), /Finishing the save\u2026\s+Leek soup was saved to your cookbook\./);
  assert.equal(server.recipes.size, 1);
});

test('a save that fails after quitting is reported, with exit code 1', { skip, timeout: 20_000 }, async (t) => {
  const { cli, finish, afterwards } = await startSaving(t, [402, { error: 'Your cookbook is full.' }]);
  cli.press('\u0003');
  await cli.see('Finishing the save');
  finish();
  assert.equal(await cli.exitCode, 1);
  assert.match(afterwards(), /Leek soup was not saved\. Your cookbook is full\./);
});

test('a second Ctrl+C does not wait for the save', { skip, timeout: 20_000 }, async (t) => {
  const { cli, afterwards } = await startSaving(t);
  cli.press('\u0003');
  await cli.see('Finishing the save');
  cli.press('\u0003');
  assert.equal(await cli.exitCode, 130);
  assert.doesNotMatch(afterwards(), /saved/);
});

test('--no-save opens the app, which then does not save by itself', { skip, timeout: 20_000 }, async (t) => {
  const { cli, server } = await openSoup(t, undefined, '--no-save');
  await cli.see('Not saved');
  await delay(500);
  cli.press('q');
  assert.equal(await cli.exitCode, 0);
  assert.equal(server.parses.length, 0);
  assert.doesNotMatch(cli.output(), /Saving to your|Finishing the save/);
});
