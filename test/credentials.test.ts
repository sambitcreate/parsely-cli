import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runCliCommand } from '../src/cli-commands.js';
import {
  clearCredentials,
  getCredentialsFilePath,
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
    assert.ok(storedSecret);
    assert.equal(fs.existsSync(saved.filePath), false);

    const loaded = loadCredentials({
      configDir: dir,
      keychainBackend: keychain,
      env: {},
    });
    assert.deepEqual(loaded, { apiKey: VALID_KEY, apiUrl: 'https://parsely.recipes', source: 'keychain' });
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

/** Stand-in for macOS `security`, which is locked while the file `locked` exists. */
const SECURITY = `
cd "\${0%/*}"
case "$1" in
  -i)
    [ -e locked ] && exit 0
    read -r line
    line="\${line#*-w \\"}"
    printf %s "\${line%\\"}" > secret ;;
  find-generic-password)
    [ -e locked ] && exit 36
    [ -s secret ] || exit 44
    read -r secret < secret || :
    echo "$secret" ;;
  delete-generic-password)
    [ -s secret ] || exit 44
    [ -e locked ] && exit 36
    : > secret ;;
esac
`;

/**
 * Stand-in for `secret-tool`. As with the real one, `lookup` and `clear` exit 1
 * silently when the key is locked, and only `search` tells that from no key.
 * The file `prompt` is a user who answers the unlock prompt.
 */
const SECRET_TOOL = `
cd "\${0%/*}"
case "$*" in "search --all --unlock "*|lookup*|store*) [ -e prompt ] && /bin/rm -f locked ;; esac
case "$1" in
  store)
    [ -e locked ] && { echo "Cannot create an item in a locked collection" >&2; exit 1; }
    /bin/cat > secret ;;
  search)
    [ -s secret ] || exit 0
    echo "[/1]"
    [ -e locked ] && { echo "Cannot get secret of a locked object" >&2; exit 0; }
    printf 'secret = '; /bin/cat secret ;;
  lookup)
    [ -s secret ] && [ ! -e locked ] || exit 1
    /bin/cat secret ;;
  clear)
    [ -s secret ] && [ ! -e locked ] || exit 1
    : > secret ;;
esac
`;

/**
 * A home directory with a stand-in for the system keychain tool. PATH holds
 * nothing else, so these tests cannot reach the real keychain.
 */
function setupKeychain(t: TestContext, platform: 'darwin' | 'linux', tool: string | null) {
  const dir = createTempDir();
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  if (tool !== null) {
    fs.writeFileSync(
      path.join(bin, platform === 'darwin' ? 'security' : 'secret-tool'),
      `#!/bin/sh\n${tool}\n`,
      { mode: 0o755 },
    );
  }
  const realPath = process.env['PATH'];
  process.env['PATH'] = bin;
  t.after(() => {
    process.env['PATH'] = realPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const env = { XDG_CONFIG_HOME: dir };
  const options = { env, platform };
  const flag = (name: string) => (on: boolean) => (
    on ? fs.writeFileSync(path.join(bin, name), '') : fs.rmSync(path.join(bin, name), { force: true })
  );
  return {
    login: (apiKey: string, apiUrl?: string) => saveCredentials(apiKey, apiUrl, options).storage,
    load: () => loadCredentials(options),
    setSecret: (secret: string) => fs.writeFileSync(path.join(bin, 'secret'), secret),
    setLocked: flag('locked'),
    setPromptAnswered: flag('prompt'),
    async logout() {
      let out = '';
      let err = '';
      const { exitCode = 0 } = await runCliCommand({ kind: 'logout' }, {
        env,
        credentialOptions: options,
        stdout: new PassThrough().on('data', (chunk) => { out += chunk; }),
        stderr: new PassThrough().on('data', (chunk) => { err += chunk; }),
      });
      return { exitCode, out, err };
    },
  };
}

const OTHER_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;
const STAGING = "https://staging.example.test:8443/it's(1)%20";
const KEYCHAINS = [['darwin', SECURITY], ['linux', SECRET_TOOL]] as const;

for (const [platform, tool] of KEYCHAINS) {
  test(`${platform}: logout with a locked keychain fails, and the key it leaves still belongs to its server`, async (t) => {
    const keychain = setupKeychain(t, platform, tool);
    assert.equal((await keychain.logout()).out, 'You were not signed in. No stored key was found.\n');

    const stored = { apiKey: VALID_KEY, apiUrl: STAGING, source: 'keychain' };
    assert.equal(keychain.login(VALID_KEY, STAGING), 'keychain');
    assert.deepEqual(keychain.load(), stored);

    keychain.setLocked(true);
    const failed = await keychain.logout();
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.out, '');
    assert.match(failed.err, /^Could not remove your key from the system keychain/);

    keychain.setLocked(false);
    assert.deepEqual(keychain.load(), stored);
    const done = await keychain.logout();
    assert.deepEqual(done, { exitCode: 0, out: 'Signed out of Parsely. The key was removed from this computer.\n', err: '' });
    assert.equal(keychain.load(), null);
  });

  test(`${platform}: a login made while the keychain is locked wins over the key left in it`, async (t) => {
    const keychain = setupKeychain(t, platform, tool);
    assert.equal(keychain.login(VALID_KEY), 'keychain');
    keychain.setLocked(true);
    assert.equal(keychain.login(OTHER_KEY, STAGING), 'file');
    keychain.setLocked(false);
    assert.deepEqual(keychain.load(), { apiKey: OTHER_KEY, apiUrl: STAGING, source: 'file' });

    // Logging out while locked deletes the file. The older key keeps its own server.
    keychain.setLocked(true);
    const failed = await keychain.logout();
    assert.equal(failed.exitCode, 1);
    assert.match(failed.err, /^Removed the credentials file, but could not remove your key/);
    keychain.setLocked(false);
    assert.deepEqual(keychain.load(), { apiKey: VALID_KEY, apiUrl: 'https://parsely.us', source: 'keychain' });

    // The reverse: the newer login reaches the keychain and replaces the file.
    keychain.setLocked(true);
    keychain.login(VALID_KEY);
    keychain.setLocked(false);
    assert.equal(keychain.login(OTHER_KEY, STAGING), 'keychain');
    assert.deepEqual(keychain.load(), { apiKey: OTHER_KEY, apiUrl: STAGING, source: 'keychain' });
  });
}

test('linux: logout removes a locked key once the unlock prompt is answered', async (t) => {
  const keychain = setupKeychain(t, 'linux', SECRET_TOOL);
  keychain.login(VALID_KEY);
  keychain.setLocked(true);
  keychain.setPromptAnswered(true);
  assert.equal((await keychain.logout()).exitCode, 0);
  assert.equal(keychain.load(), null);
});

test('a keychain key that does not name its server is not used, but logout removes it', async (t) => {
  const keychain = setupKeychain(t, 'linux', SECRET_TOOL);
  keychain.setSecret(VALID_KEY);
  assert.equal(keychain.load(), null);
  assert.match((await keychain.logout()).out, /Signed out/);
});

test('logout reports a keychain tool that fails, and ignores one that is not installed', async (t) => {
  for (const [platform, tool] of [
    ['darwin', 'exit 128'], ['linux', 'echo "Cannot autolaunch D-Bus" >&2; exit 1'],
  ] as const) {
    const failed = await setupKeychain(t, platform, tool).logout();
    assert.equal(failed.exitCode, 1, platform);
    assert.match(failed.err, /^Could not remove your key from the system keychain/);
  }
  assert.deepEqual(
    await setupKeychain(t, 'linux', null).logout(),
    { exitCode: 0, out: 'You were not signed in. No stored key was found.\n', err: '' },
  );
});

test('a config folder that is not an absolute path is ignored, so the key never lands in the current folder', () => {
  for (const folder of ['conf', '~/.config', './x']) {
    assert.equal(
      getCredentialsFilePath({ XDG_CONFIG_HOME: folder }),
      path.join(os.homedir(), '.config', 'parsely', 'credentials.json'),
    );
  }
  assert.equal(getCredentialsFilePath({ XDG_CONFIG_HOME: '/etc/xdg' }), '/etc/xdg/parsely/credentials.json');
});
