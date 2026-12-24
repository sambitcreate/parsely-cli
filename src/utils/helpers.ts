import { parse as parseDotenv } from 'dotenv';
import dns from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import net from 'node:net';

const ANSI_ESCAPE_PATTERN =
  /\u001B(?:\][^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)|[PX^_][^\u001B\u009C]*(?:\u001B\\|\u009C)|\[[0-?]*[ -/]*[@-~]|[ -/]+[0-~]|[0-?@-OQ-WY-Z\\`-~])|\u009D[^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)|[\u0090\u0098\u009E\u009F][^\u001B\u009C]*(?:\u001B\\|\u009C)|\u009B[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/**
 * Convert an ISO 8601 duration string (e.g. "PT1H30M") to total minutes.
 * Returns -1 when the input is not parseable.
 */
export function isoToMinutes(duration: string | undefined): number {
  if (!duration || typeof duration !== 'string') return -1;

  const match = duration.match(
    /^P(?:(\d+(?:\.\d+)?)D)?T?(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/,
  );
  if (!match) return -1;

  const days = Number.parseFloat(match[1] || '0');
  const hours = Number.parseFloat(match[2] || '0');
  const minutes = Number.parseFloat(match[3] || '0');
  const seconds = Number.parseFloat(match[4] || '0');

  return Math.ceil(days * 1440 + hours * 60 + minutes + seconds / 60);
}

/**
 * Format minutes into a human-readable string (e.g. "1h 30m").
 */
export function formatMinutes(mins: number): string {
  if (mins < 0) return 'N/A';
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function resolveUserConfigPath(): string {
  const xdgConfigHome = process.env['XDG_CONFIG_HOME']?.trim();
  const baseDir =
    xdgConfigHome && isAbsolute(xdgConfigHome)
      ? xdgConfigHome
      : join(homedir(), '.config');

  return join(baseDir, 'parsely', '.env');
}

/**
 * Load allowlisted OpenAI configuration without mutating process.env.
 * Checks process.env.OPENAI_API_KEY first, then falls back to reading only
 * OPENAI_API_KEY from $XDG_CONFIG_HOME/parsely/.env or ~/.config/parsely/.env.
 */
export function loadConfig(): { openaiApiKey?: string } {
  const envApiKey = process.env['OPENAI_API_KEY'];
  if (envApiKey) {
    return {
      openaiApiKey: envApiKey,
    };
  }

  let raw: string;
  try {
    raw = readFileSync(resolveUserConfigPath(), 'utf8');
  } catch {
    return {
      openaiApiKey: undefined,
    };
  }

  const parsed = parseDotenv(raw);
  return {
    openaiApiKey: parsed['OPENAI_API_KEY'] || undefined,
  };
}

export function sanitizeTerminalText(input: string): string {
  let sanitized = input;
  let previous: string;

  do {
    previous = sanitized;
    sanitized = sanitized.replace(ANSI_ESCAPE_PATTERN, '');
  } while (sanitized !== previous);

  return sanitized.replace(CONTROL_CHAR_PATTERN, '');
}

/** Apply `sanitizeTerminalText` to every string in a parsed JSON value. */
export function sanitizeJsonStrings<T>(value: T): T {
  if (typeof value === 'string') return sanitizeTerminalText(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonStrings(item)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeJsonStrings(item)]),
    ) as T;
  }
  return value;
}

export function sanitizeSingleLineInput(input: string): string {
  return input.replace(/[\r\n]+/g, '');
}

const MAX_WRAPPER_UNWRAP_DEPTH = 5;

const TRACKING_AND_REFERRAL_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'mibextid',
  'ref_src',
  'si',
  'srsltid',
  'smid',
  'extcode',
  'ref',
  'find_method',
  'search_term',
  'unlocked_article_code',
]);

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === domain || host.endsWith(`.${domain}`);
}

function isGoogleWebHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  return /^google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})$/i.test(host);
}

function parseAbsoluteHttpUrl(candidate: string | null): URL | null {
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function unwrapKnownWrapper(url: URL): URL | null {
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // Google AMP cache (/amp/s/... or /amp/...)
  if (isGoogleWebHostname(url.hostname)) {
    const ampMatch = url.pathname.match(/^\/amp\/(?:(s)\/)?(.+)$/i);
    if (ampMatch) {
      const scheme = ampMatch[1] ? 'https://' : 'http://';
      return parseAbsoluteHttpUrl(`${scheme}${ampMatch[2]}`);
    }
    if (path === '/url') {
      return parseAbsoluteHttpUrl(url.searchParams.get('url'))
        ?? parseAbsoluteHttpUrl(url.searchParams.get('q'));
    }
  }

  // Facebook redirect (/l.php?u=...)
  if (
    (host === 'facebook.com' || host === 'l.facebook.com' || host === 'lm.facebook.com' || host === 'm.facebook.com')
    && path === '/l.php'
  ) {
    return parseAbsoluteHttpUrl(url.searchParams.get('u'));
  }

  // Outlook SafeLinks
  if (host === 'safelinks.protection.outlook.com' || host.endsWith('.safelinks.protection.outlook.com')) {
    return parseAbsoluteHttpUrl(url.searchParams.get('url'));
  }

  // DuckDuckGo redirect (/l/?uddg=...)
  if (host === 'duckduckgo.com' && path === '/l') {
    return parseAbsoluteHttpUrl(url.searchParams.get('uddg'));
  }

  // JustTheRecipe (?url=...)
  if (hostMatchesDomain(url.hostname, 'justtherecipe.com')) {
    return parseAbsoluteHttpUrl(url.searchParams.get('url'));
  }

  // Cooked.wiki (?url=... or /https://...)
  if (hostMatchesDomain(url.hostname, 'cooked.wiki')) {
    const queryTarget = parseAbsoluteHttpUrl(url.searchParams.get('url'));
    if (queryTarget) return queryTarget;
    const pathCandidate = url.pathname
      .replace(/^\/+/, '')
      .replace(/^(https?):\/(?!\/)/i, '$1://');
    return parseAbsoluteHttpUrl(pathCandidate);
  }

  // PrintFriendly (?url=...)
  if (hostMatchesDomain(url.hostname, 'printfriendly.com')) {
    return parseAbsoluteHttpUrl(url.searchParams.get('url'));
  }

  return null;
}

export function normalizeRecipeUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  // Never coerce relative/absolute filesystem paths or existing local files to https://.
  if (
    trimmed.startsWith('./')
    || trimmed.startsWith('../')
    || trimmed.startsWith('/')
    || trimmed.startsWith('~/')
    || /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return null;
  }

  if (!/^https?:\/\//i.test(trimmed) && existsSync(resolve(process.cwd(), trimmed))) {
    return null;
  }

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (!isValidUrl(candidate)) return null;

  let current: URL;
  try {
    current = new URL(candidate);
  } catch {
    return null;
  }

  for (let hop = 0; hop < MAX_WRAPPER_UNWRAP_DEPTH; hop += 1) {
    const unwrapped = unwrapKnownWrapper(current);
    if (!unwrapped) break;
    current = unwrapped;
  }

  if (!isValidUrl(current.toString())) return null;

  current.hash = '';
  if (
    (current.protocol === 'http:' && current.port === '80')
    || (current.protocol === 'https:' && current.port === '443')
  ) {
    current.port = '';
  }
  current.pathname = current.pathname.replace(/\.amp(\/?)$/i, '$1');

  for (const key of [...current.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_AND_REFERRAL_PARAMS.has(lower)) {
      current.searchParams.delete(key);
    }
  }

  return current.toString();
}

export function getUrlHost(url?: string): string {
  if (!url) return '';

  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return sanitizeTerminalText(url);
  }
}

const DNS_TIMEOUT_MS = 5_000;

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, oct) => (acc << 8) + (parseInt(oct, 10) & 0xff), 0) >>> 0;
}

export function isPrivateIPv4(ip: string): boolean {
  if (net.isIP(ip) !== 4) return true;
  const x = ipv4ToInt(ip);
  const inRange = (start: string, end: string) => x >= ipv4ToInt(start) && x <= ipv4ToInt(end);
  return (
    inRange('0.0.0.0', '0.255.255.255') || // this network (0/8)
    inRange('10.0.0.0', '10.255.255.255') || // RFC 1918 (10/8)
    inRange('100.64.0.0', '100.127.255.255') || // CGNAT (100.64/10)
    inRange('127.0.0.0', '127.255.255.255') || // loopback (127/8)
    inRange('169.254.0.0', '169.254.255.255') || // link-local / cloud metadata (169.254/16)
    inRange('172.16.0.0', '172.31.255.255') || // RFC 1918 (172.16/12)
    inRange('192.0.0.0', '192.0.0.255') || // IETF protocol assignments (192.0.0/24)
    inRange('192.0.2.0', '192.0.2.255') || // TEST-NET-1 (RFC 5737)
    inRange('192.168.0.0', '192.168.255.255') || // RFC 1918 (192.168/16)
    inRange('198.18.0.0', '198.19.255.255') || // benchmarking (RFC 2544)
    inRange('198.51.100.0', '198.51.100.255') || // TEST-NET-2 (RFC 5737)
    inRange('203.0.113.0', '203.0.113.255') || // TEST-NET-3 (RFC 5737)
    inRange('224.0.0.0', '239.255.255.255') || // multicast (224/4)
    inRange('240.0.0.0', '255.255.255.254') || // reserved future use (240/4)
    x === 0xffffffff // limited broadcast 255.255.255.255
  );
}

/**
 * Expand an IPv6 address string to its canonical 16-byte representation.
 * Returns null if the input is not a valid IPv6 literal.
 */
function expandIPv6(ip: string): Uint8Array | null {
  if (!net.isIPv6(ip)) return null;

  const noZone = ip.split('%')[0]!;
  let core = noZone.toLowerCase();

  const lastColon = core.lastIndexOf(':');
  const tail = lastColon >= 0 ? core.slice(lastColon + 1) : '';
  if (net.isIPv4(tail)) {
    const [a, b, c, d] = tail.split('.').map((o) => parseInt(o, 10));
    if ([a, b, c, d].some((v) => Number.isNaN(v))) return null;
    const hi = ((a! << 8) | b!).toString(16);
    const lo = ((c! << 8) | d!).toString(16);
    core = core.slice(0, lastColon + 1) + hi + ':' + lo;
  }

  const halves = core.split('::');
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(':') : [];
  const tailParts = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (head.length + tailParts.length > 8) return null;

  const fillCount = 8 - head.length - tailParts.length;
  const fill = halves.length === 2 ? Array<string>(fillCount).fill('0') : [];
  const groups = [...head, ...fill, ...tailParts];
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i] ?? '0';
    if (g.length > 4 || !/^[0-9a-f]*$/.test(g)) return null;
    const value = parseInt(g === '' ? '0' : g, 16);
    if (Number.isNaN(value)) return null;
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function bytesToIPv4(bytes: Uint8Array, offset: number): string {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

export function isPrivateIPv6(ip: string): boolean {
  const bytes = expandIPv6(ip);
  if (!bytes) return true;

  // Loopback ::1 and unspecified ::
  const allZeroFirst15 = bytes.slice(0, 15).every((b) => b === 0);
  if (allZeroFirst15 && (bytes[15] === 0 || bytes[15] === 1)) return true;

  // Unique local fc00::/7
  if ((bytes[0]! & 0xfe) === 0xfc) return true;

  // Link-local fe80::/10
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true;

  // Deprecated site-local fec0::/10
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return true;

  // Local-use NAT64 64:ff9b:1::/48
  if (
    bytes[0] === 0x00 && bytes[1] === 0x64 &&
    bytes[2] === 0xff && bytes[3] === 0x9b &&
    bytes[4] === 0x00 && bytes[5] === 0x01
  ) {
    return true;
  }

  // IANA non-public special-purpose ranges: benchmarking 2001:2::/48,
  // documentation 3fff::/20, and SRv6 segment identifiers 5f00::/16.
  if (
    (bytes[0] === 0x20 && bytes[1] === 0x01 &&
      bytes[2] === 0x00 && bytes[3] === 0x02 &&
      bytes[4] === 0x00 && bytes[5] === 0x00) ||
    (bytes[0] === 0x3f && bytes[1] === 0xff && (bytes[2]! & 0xf0) === 0x00) ||
    (bytes[0] === 0x5f && bytes[1] === 0x00)
  ) {
    return true;
  }

  // Multicast ff00::/8
  if (bytes[0] === 0xff) return true;

  // Documentation 2001:db8::/32
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return true;
  }

  // ORCHIDv2 2001:20::/28
  if (
    bytes[0] === 0x20 && bytes[1] === 0x01 &&
    bytes[2] === 0x00 && (bytes[3]! & 0xf0) === 0x20
  ) {
    return true;
  }

  // Discard-only 100::/64 and dummy prefix 100:0:0:1::/64
  if (
    bytes[0] === 0x01 && bytes[1] === 0x00 &&
    bytes.slice(2, 7).every((b) => b === 0) &&
    (bytes[7] === 0x00 || bytes[7] === 0x01)
  ) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96
  if (
    bytes.slice(0, 10).every((b) => b === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return isPrivateIPv4(bytesToIPv4(bytes, 12));
  }

  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (
    bytes.slice(0, 8).every((b) => b === 0) &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    bytes[10] === 0x00 &&
    bytes[11] === 0x00
  ) {
    return isPrivateIPv4(bytesToIPv4(bytes, 12));
  }

  // IPv4-compatible ::a.b.c.d/96
  if (bytes.slice(0, 12).every((b) => b === 0)) {
    return isPrivateIPv4(bytesToIPv4(bytes, 12));
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (
    bytes[0] === 0x00 && bytes[1] === 0x64 &&
    bytes[2] === 0xff && bytes[3] === 0x9b &&
    bytes.slice(4, 12).every((b) => b === 0)
  ) {
    return isPrivateIPv4(bytesToIPv4(bytes, 12));
  }

  // 6to4 2002::/16 — bytes [2..5] hold the embedded IPv4 address
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return isPrivateIPv4(bytesToIPv4(bytes, 2));
  }

  // Teredo 2001::/32 — last 4 bytes are XOR-obfuscated IPv4
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    const teredo = `${bytes[12]! ^ 0xff}.${bytes[13]! ^ 0xff}.${bytes[14]! ^ 0xff}.${bytes[15]! ^ 0xff}`;
    return isPrivateIPv4(teredo);
  }

  return false;
}

export function normalizeUrlHostname(hostname: string): string {
  let normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  return normalized;
}

export function isUnsafeIpAddress(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) return isPrivateIPv4(address);
  if (kind === 6) return isPrivateIPv6(address);
  return true;
}

/**
 * Validates that a URL is a well-formed http(s) URL targeting a public host.
 *
 * Rejects:
 *   - non-http(s) schemes (file:, javascript:, data:, etc.)
 *   - embedded credentials (user:pass@host)
 *   - localhost, ip6-localhost, and mDNS hostnames (.internal, .local), including trailing-dot forms
 *   - loopback / link-local / private / CGNAT / multicast / reserved IPv4 ranges
 *   - cloud metadata endpoint 169.254.169.254
 *   - loopback / unique-local / link-local / transition IPv6 ranges (::1, fc00::/7, fe80::/10,
 *     NAT64, 6to4, Teredo, IPv4-mapped/compatible/translated)
 */
export function isValidUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }

  const host = normalizeUrlHostname(parsed.hostname);
  if (!host || host.includes('%')) return false;

  if (host === 'localhost' || host === 'ip6-localhost' || host.endsWith('.localhost')) {
    return false;
  }
  if (host.endsWith('.internal') || host.endsWith('.local')) return false;

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    if (isPrivateIPv4(host)) return false;
  } else if (ipVersion === 6) {
    if (isPrivateIPv6(host)) return false;
  } else if (host.includes(':') || /(^|\.)(\d+|0x[\da-f]*)$/.test(host)) {
    // A name whose last label is a number (decimal, octal, or hex) is an IPv4
    // literal to some resolvers, and no top-level domain is one. `new URL`
    // turns most of these into plain quads, but not all, such as `0x7f.1..`.
    return false;
  }

  return true;
}

function createDnsAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function withDnsTimeout<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createDnsAbortError(signal));
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error('DNS lookup timed out')), DNS_TIMEOUT_MS);
  });

  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(createDnsAbortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })
    : undefined;

  let dnsPromise: Promise<T>;
  try {
    dnsPromise = operation();
  } catch (error) {
    if (timeout) clearTimeout(timeout);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    return Promise.reject(error);
  }

  return Promise.race(
    abortPromise ? [dnsPromise, timeoutPromise, abortPromise] : [dnsPromise, timeoutPromise],
  ).finally(() => {
    if (timeout) clearTimeout(timeout);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

/**
 * Resolve all DNS addresses for a hostname and verify every returned IP is public.
 * Rejects if DNS returns no records or any record resolves to a non-public IP range.
 */
export async function resolvePublicHostAddresses(
  hostname: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (signal?.aborted) {
    throw createDnsAbortError(signal);
  }

  const normalized = normalizeUrlHostname(hostname);
  const ipVersion = net.isIP(normalized);
  if (ipVersion !== 0) {
    if (isUnsafeIpAddress(normalized)) {
      throw new Error(`Blocked unsafe IP address: ${normalized}`);
    }
    return [normalized];
  }

  const records = await withDnsTimeout(
    () => dns.lookup(normalized, { all: true, verbatim: true }),
    signal,
  );

  if (signal?.aborted) {
    throw createDnsAbortError(signal);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${normalized}`);
  }

  const addresses: string[] = [];
  for (const record of records) {
    if (!record?.address || isUnsafeIpAddress(record.address)) {
      throw new Error(`Blocked unsafe DNS resolution for ${normalized}`);
    }
    addresses.push(record.address);
  }

  return addresses;
}

/**
 * Validate a URL both syntactically (scheme, credentials, hostname, IP ranges)
 * and via async DNS resolution so hostnames resolving to non-public IPs are rejected.
 */
export async function assertSafePublicUrl(url: string, signal?: AbortSignal): Promise<URL> {
  if (signal?.aborted) {
    throw createDnsAbortError(signal);
  }

  if (!isValidUrl(url)) {
    throw new Error('Invalid URL. Please enter a valid public http or https recipe URL.');
  }

  const parsed = new URL(url);
  const host = normalizeUrlHostname(parsed.hostname);
  if (net.isIP(host) === 0) {
    await resolvePublicHostAddresses(host, signal);
  }

  return parsed;
}

export type AppPhase = 'idle' | 'scraping' | 'display' | 'error';

export function buildOccurrenceKeys(items: string[]): string[] {
  const counts = new Map<string, number>();

  return items.map((item) => {
    const count = (counts.get(item) ?? 0) + 1;
    counts.set(item, count);
    return `${item}-${count}`;
  });
}
