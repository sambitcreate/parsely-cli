import {
  DEFAULT_PARSELY_API_URL,
  loadCredentials,
  resolveCredentialBaseUrl,
  saveCredentials,
  type CredentialStoreOptions,
} from './credentials.js';
import { ParselyClient, type ConnectionStatusResult } from './parsely-client.js';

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

/** Checks the key with the server, and stores it only when it works. */
export async function signIn(
  apiKey: string,
  { baseUrl, credentialOptions, fetchImpl, signal }: AccountOptions & { baseUrl: string; signal?: AbortSignal },
): Promise<{ connection: ConnectionStatusResult; saved: ReturnType<typeof saveCredentials> }> {
  const client = new ParselyClient({ apiKey, baseUrl, fetchImpl });
  await client.initialize(signal);
  const connection = await client.checkConnectionStatus(signal);
  signal?.throwIfAborted();
  const saved = saveCredentials(
    apiKey,
    baseUrl === DEFAULT_PARSELY_API_URL ? undefined : baseUrl,
    credentialOptions,
  );
  return { connection, saved };
}
