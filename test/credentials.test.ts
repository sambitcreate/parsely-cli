import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearCredentials,
  isValidParselyApiKey,
  loadCredentials,
  maskApiKey,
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
