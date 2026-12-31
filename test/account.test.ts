import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signIn } from '../src/services/account.js';
import { exitCodeForError } from '../src/utils/errors.js';
import { apiKeysPageUrl, openInBrowser } from '../src/utils/open-url.js';
import { startFakeMcpServer } from './support/fake-mcp-server.js';

const API_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;

test('signing in says whether the key can save, and when it ends', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const signInTo = async (options: { access?: 'cookbook-read'; expiresAt?: number }, apiKey = API_KEY) => {
    const server = await startFakeMcpServer({ apiKey: API_KEY, ...options });
    t.after(() => server.close());
    return signIn(apiKey, { baseUrl: server.baseUrl, credentialOptions: { configDir: dir, keychainBackend: null, env: {} } });
  };

  const full = await signInTo({});
  assert.equal(full.readOnly, false);
  assert.equal(full.expiresAt, undefined);

  const readOnly = await signInTo({ access: 'cookbook-read', expiresAt: Date.UTC(2027, 2, 1) });
  assert.equal(readOnly.readOnly, true);
  assert.equal(readOnly.expiresAt?.toISOString(), '2027-03-01T00:00:00.000Z');

  await assert.rejects(signInTo({}, API_KEY.replaceAll('d', 'e')), (error: Error) => {
    assert.equal(error.message, 'Parsely rejected this key. Copy all of it, or create a new one.');
    assert.equal(exitCodeForError(error), 3);
    return true;
  });
});

test('the page for making keys belongs to the server in use', () => {
  assert.equal(apiKeysPageUrl('https://parsely.us'), 'https://parsely.us/settings/api-keys');
  assert.equal(apiKeysPageUrl('http://localhost:3000/'), 'http://localhost:3000/settings/api-keys');
});

/** Opens a link with a stand-in program that ends with this code. */
async function open(url: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, script = 'process.exit(0)') {
  const started: string[][] = [];
  const opened = await openInBrowser(url, {
    platform,
    env,
    launch: (command, args, options) => {
      started.push([command, ...args]);
      return spawn(script ? process.execPath : '/no/such/program', ['-e', script], options);
    },
  });
  return { opened, started };
}

test('a link opens with the program of the system, as one argument', async () => {
  const url = 'https://parsely.us/settings/api-keys?a=1&b=2';
  assert.deepEqual(await open(url, 'darwin', {}), { opened: true, started: [['open', url]] });
  assert.deepEqual(await open(url, 'linux', { DISPLAY: ':0' }), { opened: true, started: [['xdg-open', url]] });
  assert.deepEqual(await open(url, 'linux', { WAYLAND_DISPLAY: 'wayland-0' }), { opened: true, started: [['xdg-open', url]] });
  assert.deepEqual(await open(url, 'win32', {}), {
    opened: true, started: [['rundll32', 'url.dll,FileProtocolHandler', url]],
  });
});

test('no browser is opened where nobody would see it, or for anything but a web page', async () => {
  const nothing = { opened: false, started: [] };
  assert.deepEqual(await open('https://parsely.us', 'linux', {}), nothing);
  assert.deepEqual(await open('https://parsely.us', 'darwin', { SSH_CONNECTION: '10.0.0.1 22' }), nothing);
  assert.deepEqual(await open('https://parsely.us', 'linux', { DISPLAY: ':0', SSH_TTY: '/dev/pts/0' }), nothing);
  assert.deepEqual(await open('file:///etc/hosts', 'darwin', {}), nothing);
  assert.deepEqual(await open('not a link', 'darwin', {}), nothing);
});

test('a browser that does not open is reported', async () => {
  assert.equal((await open('https://parsely.us', 'darwin', {}, 'process.exit(3)')).opened, false);
  assert.equal((await open('https://parsely.us', 'darwin', {}, '')).opened, false);
  // Some systems keep the program running for as long as the browser is open.
  assert.equal((await open('https://parsely.us', 'darwin', {}, 'setTimeout(() => {}, 4000)')).opened, true);
});
