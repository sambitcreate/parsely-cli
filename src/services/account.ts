import {
  DEFAULT_PARSELY_API_URL,
  loadCredentials,
  resolveCredentialBaseUrl,
  saveCredentials,
  type CredentialStoreOptions,
} from './credentials.js';
import { ParselyClient, type ConnectionStatusResult } from './parsely-client.js';
import { ParselyApiError } from '../utils/errors.js';

interface AccountOptions {
  credentialOptions?: CredentialStoreOptions;
  fetchImpl?: typeof fetch;
}

/** A client for the signed-in account, or null when there is none. */
export function connect(options: AccountOptions & { apiUrl?: string } = {}): ParselyClient | null {
  const credentials = loadCredentials(options.credentialOptions);
  return credentials && new ParselyClient({
    apiKey: credentials.apiKey,
    baseUrl: resolveCredentialBaseUrl(credentials, options.apiUrl, options.credentialOptions?.env),
    fetchImpl: options.fetchImpl,
  });
}

export interface KeyAccess {
  /** A read-only key cannot save recipes. */
  readOnly: boolean;
  /** When the key stops working, if the server says so. */
  expiresAt?: Date;
}

export function readAccess({ access, expiresAt }: ConnectionStatusResult): KeyAccess {
  return {
    readOnly: access !== 'cookbook-read-write',
    expiresAt: expiresAt === undefined ? undefined : new Date(expiresAt),
  };
}

interface SignedIn extends KeyAccess {
  saved: ReturnType<typeof saveCredentials>;
}

/** Checks the key with the server, and stores it only when it works. */
export async function signIn(
  apiKey: string,
  { baseUrl, credentialOptions, fetchImpl, signal }: AccountOptions & { baseUrl: string; signal?: AbortSignal },
): Promise<SignedIn> {
  const client = new ParselyClient({ apiKey, baseUrl, fetchImpl });
  await client.initialize(signal);
  const connection = await client.checkConnectionStatus(signal).catch((error: unknown) => {
    if (!(error instanceof ParselyApiError) || error.status !== 401) throw error;
    throw new ParselyApiError('Parsely rejected this key. Copy all of it, or create a new one.', error.status, error.code);
  });
  signal?.throwIfAborted();
  const saved = saveCredentials(
    apiKey,
    baseUrl === DEFAULT_PARSELY_API_URL ? undefined : baseUrl,
    credentialOptions,
  );
  return { saved, ...readAccess(connection) };
}
