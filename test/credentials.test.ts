import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runCliCommand } from '../src/cli-commands.js';
import {
  clearCredentials,
  isValidParselyApiKey,
  loadCredentials,
  maskApiKey,
  resolveApiBaseUrl,
  resolveCredentialBaseUrl,
  saveCredentials,
  type KeychainBackend,
} from '../src/services/credentials.js';

const VALID_KEY = `parsely_mcp_v1_${'a'.repeat(16)}_${'b'.repeat(43)}`;

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-creds-test-'));
}

test('isValidParselyApiKey validates personal parsely_mcp_v1_ keys', () => {
  assert.equal(isValidParselyApiKey(VALID_KEY), true);
  assert.equal(isValidParselyApiKey('sk-proj-not-a-parsely-key'), false);
  assert.equal(isValidParselyApiKey('parsely_mcp_v1_short'), false);
  assert.equal(isValidParselyApiKey(''), false);
});

test('saveCredentials writes 0600 file when keychain is unavailable and loadCredentials reads it', () => {
  const dir = createTempDir();
  try {
    const saved = saveCredentials(VALID_KEY, 'https://staging.parsely.recipes/', {
      configDir: dir,
      keychainBackend: null,
      env: {},
    });

    assert.equal(saved.storage, 'file');
    const stat = fs.statSync(saved.filePath);
    assert.equal(stat.mode & 0o777, 0o600);

    const loaded = loadCredentials({
      configDir: dir,
      keychainBackend: null,
      env: {},
    });
    assert.deepEqual(loaded, {
      apiKey: VALID_KEY,
      apiUrl: 'https://staging.parsely.recipes',
      source: 'file',
    });

    const cleared = clearCredentials({
      configDir: dir,
      keychainBackend: null,
      env: {},
    });
    assert.equal(cleared.removed, true);
    assert.equal(loadCredentials({ configDir: dir, keychainBackend: null, env: {} }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveCredentials stores key in keychain without writing secret to disk', () => {
  const dir = createTempDir();
  let storedSecret: string | null = null;
  const keychain: KeychainBackend = {
    read: () => storedSecret,
    write: (secret) => {
      storedSecret = secret;
      return true;
    },
    remove: () => {
      const had = storedSecret !== null;
      storedSecret = null;
      return had;
    },
  };

  try {
    const saved = saveCredentials(VALID_KEY, 'https://parsely.recipes', {
      configDir: dir,
      keychainBackend: keychain,
      env: {},
    });
    assert.equal(saved.storage, 'keychain');
    assert.equal(storedSecret, VALID_KEY);

    if (fs.existsSync(saved.filePath)) {
      const diskContent = fs.readFileSync(saved.filePath, 'utf8');
      assert.equal(diskContent.includes(VALID_KEY), false);
    }

    const loaded = loadCredentials({
      configDir: dir,
      keychainBackend: keychain,
      env: {},
    });
    assert.equal(loaded?.source, 'keychain');
    assert.equal(loaded?.apiKey, VALID_KEY);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PARSELY_API_KEY env var takes precedence over keychain and file', () => {
  const dir = createTempDir();
  const envKey = 'parsely_mcp_v1_env_override_key_999999999999';
  try {
    saveCredentials(VALID_KEY, undefined, {
      configDir: dir,
      keychainBackend: null,
      env: {},
    });

    const loaded = loadCredentials({
      configDir: dir,
      keychainBackend: null,
      env: { PARSELY_API_KEY: envKey },
    });
    assert.equal(loaded?.source, 'env');
    assert.equal(loaded?.apiKey, envKey);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maskApiKey redacts the secret body', () => {
  const masked = maskApiKey(VALID_KEY);
  assert.ok(masked.startsWith('parsely_mcp_v1_'));
  assert.equal(masked.includes('b'.repeat(20)), false);
  assert.ok(masked.endsWith('bbbb'));
});

test('resolveApiBaseUrl requires https except on loopback', () => {
  assert.equal(resolveApiBaseUrl(undefined, {}), 'https://parsely.us');
  assert.equal(resolveApiBaseUrl('http://localhost:3000/', {}), 'http://localhost:3000');
  assert.throws(() => resolveApiBaseUrl('http://parsely.us', {}), /https/);
  assert.throws(() => resolveApiBaseUrl('http://localhost.evil.test', {}), /https/);
  assert.throws(() => resolveApiBaseUrl('https://user:pass@parsely.us', {}), /username/);
  assert.throws(() => resolveApiBaseUrl('parsely.us', {}), /Invalid Parsely API URL/);
});

test('a stored key is never sent to a server other than the one it was saved for', () => {
  const stored = { apiKey: VALID_KEY, source: 'keychain' as const };
  assert.throws(() => resolveCredentialBaseUrl(stored, 'https://evil.test', {}), /was not sent/);
  assert.throws(
    () => resolveCredentialBaseUrl(stored, undefined, { PARSELY_API_URL: 'https://evil.test' }),
    /was not sent/,
  );
  assert.equal(resolveCredentialBaseUrl(stored, undefined, {}), 'https://parsely.us');
  assert.equal(
    resolveCredentialBaseUrl({ ...stored, apiUrl: 'https://staging.example.com' }, undefined, {}),
    'https://staging.example.com',
  );
});

test('an env key does not inherit the stored API URL, and rewriting the file tightens its mode', () => {
  const dir = createTempDir();
  const options = { configDir: dir, keychainBackend: null, env: {} };
  try {
    const { filePath } = saveCredentials(VALID_KEY, 'https://staging.example.com', options);
    fs.chmodSync(filePath, 0o644);
    saveCredentials(VALID_KEY, 'https://staging.example.com', options);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    assert.equal(loadCredentials({ ...options, env: { PARSELY_API_KEY: VALID_KEY } })?.apiUrl, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Log out with stand-ins for the system keychain tools. PATH holds nothing
 * else, so these tests cannot reach the real keychain.
 */
async function logout(t: TestContext, platform: NodeJS.Platform, tool: string | null, file?: object) {
  const dir = createTempDir();
  const bin = path.join(dir, 'bin');
  const filePath = path.join(dir, 'parsely', 'credentials.json');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.dirname(filePath));
  if (tool !== null) {
    fs.writeFileSync(
      path.join(bin, platform === 'darwin' ? 'security' : 'secret-tool'),
      `#!/bin/sh\necho "$@" >> '${dir}/calls'\n${tool}\n`,
      { mode: 0o755 },
    );
  }
  if (file) fs.writeFileSync(filePath, JSON.stringify(file));
  const realPath = process.env['PATH'];
  process.env['PATH'] = bin;
  t.after(() => {
    process.env['PATH'] = realPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let out = '';
  let err = '';
  const env = { XDG_CONFIG_HOME: dir };
  try {
    const { exitCode = 0 } = await runCliCommand({ kind: 'logout' }, {
      env,
      credentialOptions: { env, platform },
      stdout: new PassThrough().on('data', (chunk) => { out += chunk; }),
      stderr: new PassThrough().on('data', (chunk) => { err += chunk; }),
    });
    const calls = tool === null ? '' : fs.readFileSync(path.join(dir, 'calls'), 'utf8');
    return { exitCode, out, err, calls, fileLeft: fs.existsSync(filePath) };
  } finally {
    process.env['PATH'] = realPath;
  }
}

test('logout tells an empty keychain from one that would not give up the key', async (t) => {
  const removed = await logout(t, 'darwin', 'exit 0');
  assert.match(removed.calls, /^delete-generic-password -s parsely-cli /);
  assert.equal(removed.exitCode, 0);
  assert.match(removed.out, /Logged out/);

  for (const [platform, tool] of [['darwin', 'exit 44'], ['linux', 'exit 1'], ['linux', null]] as const) {
    const absent = await logout(t, platform, tool);
    assert.equal(absent.exitCode, 0, `${platform}: ${tool}`);
    assert.match(absent.out, /No stored Parsely credentials/);
    assert.equal(absent.err, '');
  }

  // Locked, denied, or no keyring service running.
  for (const [platform, tool] of [
    ['darwin', 'exit 36'], ['darwin', 'exit 128'], ['linux', 'echo "Cannot autolaunch D-Bus" >&2; exit 1'],
  ] as const) {
    const failed = await logout(t, platform, tool);
    assert.equal(failed.exitCode, 1, `${platform}: ${tool}`);
    assert.equal(failed.out, '');
    assert.match(failed.err, /^Could not remove your key from the system keychain/);
  }
});

test('a failed keychain removal still deletes a key kept in a file, but not the note of which server the keychain key is for', async (t) => {
  const withKey = await logout(t, 'darwin', 'exit 36', { apiKey: VALID_KEY });
  assert.equal(withKey.exitCode, 1);
  assert.equal(withKey.fileLeft, false);
  assert.match(withKey.err, /Removed the credentials file, but could not remove your key/);

  const serverOnly = await logout(t, 'darwin', 'exit 36', { apiUrl: 'https://staging.example.com' });
  assert.equal(serverOnly.exitCode, 1);
  assert.equal(serverOnly.fileLeft, true);
});

test('login still falls back to the file when the keychain can be neither written nor cleared', () => {
  const dir = createTempDir();
  const keychainBackend: KeychainBackend = {
    read: () => null,
    write: () => false,
    remove: () => { throw new Error('locked'); },
  };
  try {
    assert.equal(saveCredentials(VALID_KEY, undefined, { configDir: dir, keychainBackend, env: {} }).storage, 'file');
    assert.equal(loadCredentials({ configDir: dir, keychainBackend, env: {} })?.apiKey, VALID_KEY);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
