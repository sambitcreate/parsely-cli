import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import {
  assertSafePublicUrl,
  connectToAddresses,
  isUnsafeIpAddress,
  normalizeUrlHostname,
  resolvePublicHostAddresses,
} from './helpers.js';

/**
 * Sentinel error thrown when redirect-target validation rejects a hop
 * (e.g. redirect to a private/loopback IP, unsafe DNS record, or too many hops).
 */
export class UnsafeRedirectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeRedirectError';
  }
}

/** An answer with a status that a `Response` cannot hold, such as 999. */
export class UnknownStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = 'UnknownStatusError';
  }
}

export type SafePublicFetchInit = {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type SafePublicFetchWithRedirectsResult = {
  response: Response;
  finalUrl: string;
  redirectCount: number;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SAFE_REDIRECTS = 10;

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function nodeHeadersToWebHeaders(rawHeaders: string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (name && value != null) {
      headers.append(name, value);
    }
  }
  return headers;
}

function cancelResponseBody(response: Response): void {
  if (!response.body) return;
  try {
    void response.body.cancel().catch(() => undefined);
  } catch {
    // Ignore synchronous cancellation errors from custom/non-standard streams.
  }
}

/**
 * Perform a single HTTP(S) request pinned to DNS-validated public IP addresses.
 * Does not follow redirects automatically; preserves `Host` and TLS `servername` (SNI).
 */
export async function safePublicFetch(
  inputUrl: string,
  init: SafePublicFetchInit = {},
): Promise<Response> {
  throwIfAborted(init.signal);

  const url = new URL(inputUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only HTTP/HTTPS URLs can be fetched');
  }
  if (url.username || url.password) {
    throw new Error('URLs with credentials cannot be fetched');
  }

  const originalHostname = normalizeUrlHostname(url.hostname);
  const hostIsIp = net.isIP(originalHostname);
  if (hostIsIp !== 0 && isUnsafeIpAddress(originalHostname)) {
    throw new Error(`Unsafe connect address for ${originalHostname}`);
  }

  const addresses = await resolvePublicHostAddresses(originalHostname, init.signal);
  throwIfAborted(init.signal);

  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const requestModule = url.protocol === 'https:' ? https : http;
  const path = `${url.pathname}${url.search}`;
  const headers: Record<string, string> = {
    ...init.headers,
    Host: url.host,
  };

  return await new Promise<Response>((resolve, reject) => {
    let activeRes: http.IncomingMessage | undefined;
    let settled = false;

    const cleanupAbort = () => {
      init.signal?.removeEventListener('abort', onAbort);
    };

    const req = requestModule.request(
      {
        protocol: url.protocol,
        hostname: originalHostname,
        port,
        ...connectToAddresses(addresses),
        path,
        method: init.method ?? 'GET',
        headers,
        ...(url.protocol === 'https:' && hostIsIp === 0
          ? { servername: originalHostname }
          : {}),
      },
      (res) => {
        activeRes = res;
        res.once('close', cleanupAbort);
        res.once('end', cleanupAbort);

        try {
          const status = res.statusCode ?? 0;
          if (status > 599) throw new UnknownStatusError(status);
          const hasNoBody = init.method === 'HEAD' || [204, 205, 304].includes(status);
          const response = new Response(
            hasNoBody ? null : (Readable.toWeb(res) as ReadableStream),
            {
              status,
              statusText: res.statusMessage,
              headers: nodeHeadersToWebHeaders(res.rawHeaders),
            },
          );
          if (hasNoBody) {
            res.resume();
          }
          settled = true;
          resolve(response);
        } catch (error) {
          cleanupAbort();
          res.destroy();
          if (!settled) {
            settled = true;
            reject(error);
          }
        }
      },
    );

    const onAbort = () => {
      const error = createAbortError(init.signal);
      req.destroy(error);
      activeRes?.destroy(error);
    };

    req.on('error', (error) => {
      cleanupAbort();
      if (!settled) {
        settled = true;
        reject(error);
      }
    });

    req.once('close', () => {
      if (!activeRes) {
        cleanupAbort();
      }
    });

    if (init.signal) {
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.end();
  });
}

/**
 * Follow HTTP redirects manually (up to 10 hops), validating every target URL
 * and its DNS resolution before connecting via `safePublicFetch`.
 */
export async function safePublicFetchWithRedirects(
  inputUrl: string,
  init: SafePublicFetchInit = {},
  fetcher: typeof safePublicFetch = safePublicFetch,
): Promise<SafePublicFetchWithRedirectsResult> {
  throwIfAborted(init.signal);
  await assertSafePublicUrl(inputUrl, init.signal);

  let currentUrl = inputUrl;
  let redirectCount = 0;

  while (true) {
    throwIfAborted(init.signal);
    const response = await fetcher(currentUrl, {
      ...init,
      method: init.method ?? 'GET',
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentUrl, redirectCount };
    }

    if (redirectCount >= MAX_SAFE_REDIRECTS) {
      cancelResponseBody(response);
      throw new UnsafeRedirectError('Too many redirects');
    }

    const location = response.headers.get('location');
    if (!location) {
      return { response, finalUrl: currentUrl, redirectCount };
    }

    let nextUrl: string;
    try {
      nextUrl = new URL(location, currentUrl).href;
    } catch {
      cancelResponseBody(response);
      throw new UnsafeRedirectError('Redirect target URL could not be parsed');
    }

    try {
      await assertSafePublicUrl(nextUrl, init.signal);
    } catch (error) {
      cancelResponseBody(response);
      if (init.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw createAbortError(init.signal);
      }
      throw new UnsafeRedirectError(
        error instanceof Error ? error.message : 'Redirect target is not a safe public URL',
      );
    }

    cancelResponseBody(response);
    currentUrl = nextUrl;
    redirectCount += 1;
  }
}
