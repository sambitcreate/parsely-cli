import { config } from 'dotenv';
import { resolve } from 'path';
import dns from 'node:dns/promises';
import net from 'node:net';

const ANSI_ESCAPE_PATTERN =
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B-\u001A\u001C-\u001F\u007F-\u009F]/g;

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

/**
 * Load environment configuration from .env.local.
 */
export function loadConfig(): { openaiApiKey?: string } {
  config({ path: resolve(process.cwd(), '.env.local') });
  return {
    openaiApiKey: process.env['OPENAI_API_KEY'],
  };
}

export function sanitizeTerminalText(input: string): string {
  return input
    .replace(ANSI_ESCAPE_PATTERN, '')
    .replace(CONTROL_CHAR_PATTERN, '');
}

export function sanitizeSingleLineInput(input: string): string {
  return input.replace(/[\r\n]+/g, '');
}

export function normalizeRecipeUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  const url = /^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  return isValidUrl(url) ? url : null;
}

export function getUrlHost(url?: string): string {
  if (!url) return '';

  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, oct) => (acc << 8) + (Number.parseInt(oct, 10) & 0xff), 0) >>> 0;
}

export function isPrivateIPv4(ip: string): boolean {
  if (net.isIPv4(ip) === false) return true;
  const x = ipv4ToInt(ip);
  const inRange = (start: string, end: string) => x >= ipv4ToInt(start) && x <= ipv4ToInt(end);
  return (
    inRange('10.0.0.0', '10.255.255.255') || // 10/8 (RFC 1918)
    inRange('127.0.0.0', '127.255.255.255') || // loopback
    inRange('169.254.0.0', '169.254.255.255') || // link-local / cloud metadata
    inRange('172.16.0.0', '172.31.255.255') || // 172.16/12 (RFC 1918)
    inRange('192.168.0.0', '192.168.255.255') || // 192.168/16 (RFC 1918)
    inRange('0.0.0.0', '0.255.255.255') || // this network
    inRange('100.64.0.0', '100.127.255.255') || // CGNAT / Tailscale 100.64/10 (RFC 6598)
    inRange('224.0.0.0', '239.255.255.255') || // multicast
    inRange('240.0.0.0', '255.255.255.254') || // reserved future use (240/4)
    x === 0xffffffff || // 255.255.255.255 limited broadcast
    inRange('192.0.0.0', '192.0.0.255') || // IETF protocol assignments (192.0.0/24)
    inRange('192.0.2.0', '192.0.2.255') || // TEST-NET-1 (RFC 5737)
    inRange('198.51.100.0', '198.51.100.255') || // TEST-NET-2 (RFC 5737)
    inRange('203.0.113.0', '203.0.113.255') || // TEST-NET-3 (RFC 5737)
    inRange('198.18.0.0', '198.19.255.255') // benchmarking (RFC 2544)
  );
}

/**
 * Expand an IPv6 address to its canonical 16-byte representation.
 * Returns null if the string is not a valid IPv6 literal.
 */
function expandIPv6(ip: string): Uint8Array | null {
  if (!net.isIPv6(ip)) return null;

  const noZone = ip.split('%')[0]!;
  let core = noZone.toLowerCase();

  const lastColon = core.lastIndexOf(':');
  const tail = lastColon >= 0 ? core.slice(lastColon + 1) : '';
  if (net.isIPv4(tail)) {
    const [a, b, c, d] = tail.split('.').map((o) => Number.parseInt(o, 10));
    if ([a, b, c, d].some((v) => v === undefined || Number.isNaN(v))) return null;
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
    const value = Number.parseInt(g === '' ? '0' : g, 16);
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
  if (!bytes) {
    // Fail closed on unparseable IPv6 literals.
    return true;
  }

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

  // Benchmarking 2001:2::/48, documentation 3fff::/20, SRv6 5f00::/16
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

  // IPv4-mapped ::ffff:0:0/96 -> check embedded IPv4
  if (
    bytes.slice(0, 10).every((b) => b === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff
  ) {
    return isPrivateIPv4(bytesToIPv4(bytes, 12));
  }

  // IPv4-compatible ::a.b.c.d/96 -> check embedded IPv4
  if (bytes.slice(0, 12).every((b) => b === 0)) {
    return isPrivateIPv4(bytesToIPv4(bytes, 12));
  }

  // NAT64 well-known prefix 64:ff9b::/96 -> check embedded IPv4
  if (
    bytes[0] === 0x00 && bytes[1] === 0x64 &&
    bytes[2] === 0xff && bytes[3] === 0x9b &&
    bytes.slice(4, 12).every((b) => b === 0)
  ) {
    return isPrivateIPv4(bytesToIPv4(bytes, 12));
  }

  // 6to4 2002::/16 -> bytes [2..5] hold the embedded IPv4 address
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return isPrivateIPv4(bytesToIPv4(bytes, 2));
  }

  // Teredo 2001::/32 -> last 4 bytes are XOR-obfuscated IPv4
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    const teredo = `${bytes[12]! ^ 0xff}.${bytes[13]! ^ 0xff}.${bytes[14]! ^ 0xff}.${bytes[15]! ^ 0xff}`;
    return isPrivateIPv4(teredo);
  }

  return false;
}

export function normalizeUrlHostname(hostname: string): string {
  let normalized = hostname.toLowerCase().replace(/\.$/, '');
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
 *   - URLs containing embedded userinfo credentials
 *   - localhost, ip6-localhost, and mDNS hostnames (.localhost, .internal, .local)
 *   - loopback / link-local / private / CGNAT / benchmarking / multicast / reserved IPv4
 *   - loopback / unique-local / link-local / multicast / NAT64 / 6to4 / Teredo / mapped IPv6
 *
 * For network fetches, pair with `resolveSafeUrl` so DNS-rebinding hosts
 * (such as `127.0.0.1.nip.io`) are also rejected before connecting.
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
  if (!host) return false;

  if (host === 'localhost' || host === 'ip6-localhost' || host.endsWith('.localhost')) {
    return false;
  }
  if (host.endsWith('.internal') || host.endsWith('.local')) {
    return false;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    return !isPrivateIPv4(host);
  }
  if (ipVersion === 6) {
    return !isPrivateIPv6(host);
  }

  // Reject malformed IP-like literals (e.g. octal 0177.0.0.1) instead of
  // letting them fall through to DNS resolution.
  if (/^[\d.:a-fA-F[\]]+$/.test(host) && host.includes('.')) {
    return false;
  }

  return true;
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family?: number }>>;

export interface ResolvedSafeUrl {
  url: URL;
  hostname: string;
  address: string;
  family: 4 | 6;
}

export interface ResolveSafeUrlOptions {
  signal?: AbortSignal;
  lookup?: DnsLookupFn;
  timeoutMs?: number;
}

const DNS_TIMEOUT_MS = 5_000;

function createSignalAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

async function lookupWithTimeout(
  hostname: string,
  lookup: DnsLookupFn,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Array<{ address: string; family?: number }>> {
  if (signal?.aborted) {
    throw createSignalAbortError(signal);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new UnsafeUrlError(`DNS lookup timed out for ${hostname}`));
    }, timeoutMs);
  });

  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(createSignalAbortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })
    : undefined;

  const dnsPromise = lookup(hostname, { all: true, verbatim: true });

  try {
    return await Promise.race(
      abortPromise ? [dnsPromise, timeoutPromise, abortPromise] : [dnsPromise, timeoutPromise],
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Validate a URL synchronously and resolve its hostname via `node:dns`,
 * rejecting any target that fails DNS resolution, times out, or resolves to
 * any non-public IPv4/IPv6 address. Fails closed.
 */
export async function resolveSafeUrl(
  url: string,
  options: ResolveSafeUrlOptions = {},
): Promise<ResolvedSafeUrl> {
  const { signal, lookup = dns.lookup, timeoutMs = DNS_TIMEOUT_MS } = options;

  if (signal?.aborted) {
    throw createSignalAbortError(signal);
  }

  if (!isValidUrl(url)) {
    throw new UnsafeUrlError('URL is not a safe public http(s) URL');
  }

  const parsed = new URL(url);
  const hostname = normalizeUrlHostname(parsed.hostname);
  const ipVersion = net.isIP(hostname);

  if (ipVersion === 4 || ipVersion === 6) {
    if (isUnsafeIpAddress(hostname)) {
      throw new UnsafeUrlError(`Blocked non-public IP address: ${hostname}`);
    }
    return {
      url: parsed,
      hostname,
      address: hostname,
      family: ipVersion,
    };
  }

  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookupWithTimeout(hostname, lookup, timeoutMs, signal);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    if (error instanceof UnsafeUrlError) {
      throw error;
    }
    throw new UnsafeUrlError(`DNS resolution failed for ${hostname}`);
  }

  if (signal?.aborted) {
    throw createSignalAbortError(signal);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new UnsafeUrlError(`DNS resolution returned no addresses for ${hostname}`);
  }

  for (const record of records) {
    if (!record?.address || isUnsafeIpAddress(record.address)) {
      throw new UnsafeUrlError(`Blocked non-public resolved address for ${hostname}`);
    }
  }

  const firstAddress = records[0]!.address;
  const family = net.isIP(firstAddress) === 6 ? 6 : 4;
  return {
    url: parsed,
    hostname,
    address: firstAddress,
    family,
  };
}

export async function isSafePublicUrl(
  url: string,
  options: ResolveSafeUrlOptions = {},
): Promise<boolean> {
  try {
    await resolveSafeUrl(url, options);
    return true;
  } catch {
    return false;
  }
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
