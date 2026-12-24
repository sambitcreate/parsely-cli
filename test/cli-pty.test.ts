import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ENTER_ALT_SCREEN, EXIT_ALT_SCREEN } from '../src/cli-runtime.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliPath = fileURLToPath(new URL('../src/cli.tsx', import.meta.url));
const tsxPath = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));

// Node cannot open a pseudo terminal. Unlike script(1), Python's does not need a real one around it.
const RUN_IN_PTY = 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))';
const skip = spawnSync('python3', ['-I', '-c', 'import pty']).status !== 0 && 'needs python3 with pty';

/** Run the CLI with a pseudo terminal as its screen and, unless redirected, its keyboard. */
function startInTerminal(t: TestContext, args: string) {
  const command = `exec "${process.execPath}" "${tsxPath}" "${cliPath}" ${args}`;
  const child = spawn('python3', ['-I', '-c', RUN_IN_PTY, 'sh', '-c', command], {
    cwd: repoRoot,
    env: { ...process.env, PARSELY_DISPLAY_PALETTE: '0', PARSELY_SYNC_OUTPUT: '0' },
  });
  t.after(() => child.kill('SIGKILL'));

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

test('the UI does not open on a terminal without a keyboard', { skip, timeout: 20_000 }, async (t) => {
  const cli = startInTerminal(t, 'no-such-recipe.txt </dev/null');
  assert.equal(await cli.exitCode, 1);
  assert.match(cli.output(), /Local file not found/);
  assert.equal(cli.output().includes(ENTER_ALT_SCREEN), false);
});
