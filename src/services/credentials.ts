import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { CliError, EXIT_CODES } from '../utils/errors.js';

export const PARSELY_API_KEY_PREFIX = 'parsely_mcp_v1_';
const PARSELY_API_KEY_PATTERN = /^parsely_mcp_v1_([A-Za-z0-9_-]{16})_([A-Za-z0-9_-]{43})$/;
export const DEFAULT_PARSELY_API_URL = 'https://parsely.us';

// Unlocking a locked keychain shows a system prompt, so allow time to answer it.
const KEYCHAIN_TIMEOUT_MS = 60_000;
const KEYCHAIN_SERVICE = 'parsely-cli';
const KEYCHAIN_ACCOUNT = 'api-key';
/** Exit code of macOS `security` for errSecItemNotFound. */
const SECURITY_ITEM_NOT_FOUND = 44;

export type CredentialSource = 'env' | 'keychain' | 'file';

export interface StoredCredentials {
  apiKey: string;
  apiUrl?: string;
  source: CredentialSource;
}

export interface CredentialStoreOptions {
  env?: Record<string, string | undefined>;
  configDir?: string;
  platform?: NodeJS.Platform;
  keychainBackend?: KeychainBackend | null;
}

/** Stores one secret: the key and the server it belongs to, as `<key> <url>`. */
export interface KeychainBackend {
  read(): string | null;
  write(secret: string): boolean;
  /** False means there was nothing to remove. Throws when the key may still be there. */
  remove(): boolean;
}

export function isValidParselyApiKey(value: unknown): value is string {
  return typeof value === 'string' && PARSELY_API_KEY_PATTERN.test(value.trim());
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 24) return 'parsely_mcp_v1_***';
  return `${trimmed.slice(0, 22)}...${trimmed.slice(-4)}`;
}

export function resolveApiBaseUrl(
  override?: string,
  env: Record<string, string | undefined> = process.env,
  storedUrl?: string,
): string {
  const candidate = (
    override?.trim()
    || env['PARSELY_API_URL']?.trim()
    || storedUrl?.trim()
    || DEFAULT_PARSELY_API_URL
  );

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CliError('Invalid Parsely API URL. Expected something like https://parsely.us.', EXIT_CODES.usage);
  }
  if (parsed.username || parsed.password) {
    throw new CliError('The Parsely API URL must not contain a username or password.', EXIT_CODES.usage);
  }
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new CliError('The Parsely API URL must use https:// (http:// is allowed for localhost only).', EXIT_CODES.usage);
  }

  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

/**
 * Resolve the API URL for a loaded credential. A stored key is only ever sent
 * to the server it was verified against at login, so a stray PARSELY_API_URL or
 * --api-url cannot redirect it to another host.
 */
export function resolveCredentialBaseUrl(
  creds: StoredCredentials,
  override?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const baseUrl = resolveApiBaseUrl(override, env, creds.apiUrl);
  if (creds.source !== 'env') {
    const loginUrl = resolveApiBaseUrl(creds.apiUrl, {});
    if (new URL(baseUrl).origin !== new URL(loginUrl).origin) {
      throw new CliError(
        `Your stored key belongs to ${new URL(loginUrl).origin} and was not sent to ${new URL(baseUrl).origin}. `
        + 'Run `parsely login --api-url <url>` for that server, or set PARSELY_API_KEY.',
        EXIT_CODES.auth,
      );
    }
  }
  return baseUrl;
}

export function getCredentialsFilePath(
  env: Record<string, string | undefined> = process.env,
  configDirOverride?: string,
): string {
  if (configDirOverride) {
    return join(configDirOverride, 'credentials.json');
  }
  const xdg = env['XDG_CONFIG_HOME']?.trim();
  // Anything else would put the key in whatever folder this runs in.
  const baseDir = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
  return join(baseDir, 'parsely', 'credentials.json');
}

function createDefaultKeychainBackend(platform: NodeJS.Platform): KeychainBackend | null {
  if (platform === 'darwin') {
    return {
      read() {
        try {
          const out = execFileSync(
            'security',
            ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: KEYCHAIN_TIMEOUT_MS },
          ).trim();
          return out || null;
        } catch {
          return null;
        }
      },
      write(secret: string) {
        try {
          // Send the command over stdin: arguments are visible to every local
          // process. Refuse anything that could end the quoted string.
          if (/["\\\p{C}]/u.test(secret)) return false;
          execFileSync('security', ['-i'], {
            input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -w "${secret}"\n`,
            stdio: ['pipe', 'ignore', 'ignore'],
            timeout: KEYCHAIN_TIMEOUT_MS,
          });
          // `security -i` exits 0 even when the command fails, so read it back.
          return this.read() === secret;
        } catch {
          return false;
        }
      },
      remove() {
        try {
          execFileSync(
            'security',
            ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT],
            { stdio: ['ignore', 'ignore', 'ignore'], timeout: KEYCHAIN_TIMEOUT_MS },
          );
          return true;
        } catch (error) {
          if ((error as { status?: number }).status === SECURITY_ITEM_NOT_FOUND) return false;
          throw error;
        }
      },
    };
  }

  if (platform === 'linux') {
    const attributes = ['service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT];
    /** Unlike `lookup` and `clear`, `search` also reports items it cannot unlock. */
    const isStored = (...flags: string[]) => execFileSync(
      'secret-tool',
      ['search', '--all', ...flags, ...attributes],
      { stdio: ['ignore', 'pipe', 'ignore'], timeout: KEYCHAIN_TIMEOUT_MS },
    ).length > 0;

    return {
      read() {
        try {
          const out = execFileSync(
            'secret-tool',
            ['lookup', ...attributes],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: KEYCHAIN_TIMEOUT_MS },
          ).trim();
          return out || null;
        } catch {
          return null;
        }
      },
      write(secret: string) {
        try {
          execFileSync(
            'secret-tool',
            ['store', '--label=Parsely CLI API Key', ...attributes],
            { input: secret, stdio: ['pipe', 'ignore', 'ignore'], timeout: KEYCHAIN_TIMEOUT_MS },
          );
          return true;
        } catch {
          return false;
        }
      },
      remove() {
        try {
          if (!isStored('--unlock')) return false;
        } catch (error) {
          // Without secret-tool, login never used a keychain.
          if ((error as { code?: string }).code === 'ENOENT') return false;
          throw error;
        }
        try {
          execFileSync('secret-tool', ['clear', ...attributes], { stdio: 'ignore', timeout: KEYCHAIN_TIMEOUT_MS });
        } catch {
          // `clear` skips locked items without saying so. The next check decides.
        }
        if (isStored()) throw new Error('The key is still in the keyring.');
        return true;
      },
    };
  }

  return null;
}

function getKeychain(options: CredentialStoreOptions): KeychainBackend | null {
  if (options.keychainBackend !== undefined) {
    return options.keychainBackend;
  }
  if ((options.env ?? process.env)['PARSELY_DISABLE_KEYCHAIN'] === '1' || options.configDir) {
    return null;
  }
  return createDefaultKeychainBackend(options.platform ?? process.platform);
}

interface CredentialsFileShape {
  apiKey?: string;
  apiUrl?: string;
  updatedAt?: string;
}

function readCredentialsFile(filePath: string): CredentialsFileShape | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as CredentialsFileShape;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function loadCredentials(options: CredentialStoreOptions = {}): StoredCredentials | null {
  const env = options.env ?? process.env;
  const envKey = env['PARSELY_API_KEY']?.trim();
  const filePath = getCredentialsFilePath(env, options.configDir);
  const fileData = readCredentialsFile(filePath);

  if (envKey) {
    // The stored URL belongs to the stored key, not to this one.
    return {
      apiKey: envKey,
      apiUrl: env['PARSELY_API_URL']?.trim() || undefined,
      source: 'env',
    };
  }

  // Login deletes the file when the keychain takes the key, so a file is always
  // the newer login. The keychain may still hold a key it would not give up.
  if (fileData?.apiKey) {
    return {
      apiKey: fileData.apiKey.trim(),
      apiUrl: fileData.apiUrl,
      source: 'file',
    };
  }

  // Ignore a key that does not name its server: it must not go to the default one.
  const [apiKey, apiUrl] = getKeychain(options)?.read()?.split(' ') ?? [];
  return isValidParselyApiKey(apiKey) && apiUrl ? { apiKey, apiUrl, source: 'keychain' } : null;
}

/** Replace the file instead of rewriting it, so it never keeps wider permissions. */
function writePrivateFile(filePath: string, data: CredentialsFileShape): void {
  rmSync(filePath, { force: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
}

export function saveCredentials(
  apiKey: string,
  apiUrl?: string,
  options: CredentialStoreOptions = {},
): { storage: 'keychain' | 'file'; filePath: string } {
  const trimmedKey = apiKey.trim();
  if (!isValidParselyApiKey(trimmedKey)) {
    throw new Error(
      'Invalid Parsely API key format. Expected a personal key starting with parsely_mcp_v1_.',
    );
  }

  const env = options.env ?? process.env;
  const filePath = getCredentialsFilePath(env, options.configDir);
  const keychain = getKeychain(options);
  const normalizedUrl = apiUrl?.trim() ? apiUrl.trim().replace(/\/+$/, '') : undefined;

  if (keychain?.write(`${trimmedKey} ${normalizedUrl ?? DEFAULT_PARSELY_API_URL}`)) {
    rmSync(filePath, { force: true });
    return { storage: 'keychain', filePath };
  }

  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }

  const payload: CredentialsFileShape = {
    apiKey: trimmedKey,
    ...(normalizedUrl ? { apiUrl: normalizedUrl } : {}),
    updatedAt: new Date().toISOString(),
  };
  // Drop any older keychain entry, so it does not come back after a logout.
  try {
    keychain?.remove();
  } catch {
    // Expected when the keychain is unavailable, which is why the file is used.
  }
  writePrivateFile(filePath, payload);

  return { storage: 'file', filePath };
}

export function clearCredentials(
  options: CredentialStoreOptions = {},
): { removed: boolean; keychainFailed: boolean } {
  const env = options.env ?? process.env;
  const filePath = getCredentialsFilePath(env, options.configDir);
  let removed = false;
  let keychainFailed = false;

  try {
    removed = getKeychain(options)?.remove() ?? false;
  } catch {
    keychainFailed = true;
  }

  if (existsSync(filePath)) {
    rmSync(filePath, { force: true });
    removed = true;
  }

  return { removed, keychainFailed };
}
