import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { normalizeRecipeUrl } from './helpers.js';
import { CliError, EXIT_CODES } from './errors.js';
import { PARSELY_API_KEY_PREFIX } from '../services/credentials.js';
import type { MultimodalKind, MultimodalParsePayload } from '../services/parsely-client.js';

export const MAX_LOCAL_TEXT_BYTES = 200 * 1024; // 200 KB
/** Web pages and recipe data are read on this computer first, so they can be larger than what the server takes. */
const MAX_LOCAL_PAGE_BYTES = 5 * 1024 * 1024;
export const MAX_LOCAL_BINARY_BYTES = 4 * 1024 * 1024; // 4 MB, the server's limit

export type ClassifiedRecipeInput =
  | { type: 'url'; url: string }
  | { type: 'file'; path: string; kind: MultimodalKind; mimeType: string; filename: string }
  | { type: 'data-uri'; kind: MultimodalKind; mimeType: string; content: string; isBase64: boolean }
  | { type: 'stdin' };

const EXTENSION_MEDIA_MAP: Record<string, { kind: MultimodalKind; mimeType: string }> = {
  '.txt': { kind: 'text', mimeType: 'text/plain' },
  '.text': { kind: 'text', mimeType: 'text/plain' },
  '.md': { kind: 'markdown', mimeType: 'text/markdown' },
  '.markdown': { kind: 'markdown', mimeType: 'text/markdown' },
  '.html': { kind: 'html', mimeType: 'text/html' },
  '.htm': { kind: 'html', mimeType: 'text/html' },
  '.json': { kind: 'json', mimeType: 'application/json' },
  '.jsonld': { kind: 'json', mimeType: 'application/ld+json' },
  '.pdf': { kind: 'pdf', mimeType: 'application/pdf' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.heic': { kind: 'image', mimeType: 'image/heic' },
  '.heif': { kind: 'image', mimeType: 'image/heif' },
};

const MIME_TO_KIND: Record<string, MultimodalKind> = {
  'text/plain': 'text',
  'text/markdown': 'markdown',
  'text/x-markdown': 'markdown',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'application/json': 'json',
  'application/ld+json': 'json',
  'application/pdf': 'pdf',
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'image/heic': 'image',
  'image/heif': 'image',
};

export function looksLikeLocalFilePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (trimmed === '-') return false;
  if (
    trimmed.startsWith('./')
    || trimmed.startsWith('../')
    || trimmed.startsWith('/')
    || trimmed.startsWith('~/')
    || /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return true;
  }

  const ext = extname(trimmed).toLowerCase();
  if (ext && ext in EXTENSION_MEDIA_MAP && !trimmed.includes('://')) {
    return true;
  }

  return false;
}

/** The shell leaves "~/" alone after an equals sign. */
export function resolveUserPath(rawPath: string, cwd: string): string {
  return rawPath.startsWith('~/') ? resolve(homedir(), rawPath.slice(2)) : resolve(cwd, rawPath);
}

function parseDataUri(raw: string): ClassifiedRecipeInput {
  const match = raw.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/i);
  if (!match) {
    throw new Error('Malformed data: URI.');
  }
  const rawMime = (match[1] ?? 'text/plain').trim().toLowerCase();
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? '';
  const kind = MIME_TO_KIND[rawMime];
  if (!kind) {
    throw new Error(`Unsupported data: URI media type "${rawMime}".`);
  }
  return {
    type: 'data-uri',
    kind,
    mimeType: rawMime,
    content: isBase64 ? payload : decodeURIComponent(payload),
    isBase64,
  };
}

export function classifyRecipeInput(
  rawInput: string | undefined,
  options: { cwd?: string; fileExists?: (path: string) => boolean; stdinIsTTY?: boolean } = {},
): ClassifiedRecipeInput {
  const exists = options.fileExists ?? existsSync;
  const cwd = options.cwd ?? process.cwd();
  const trimmed = rawInput?.trim() ?? '';

  if (trimmed === '-' || (!trimmed && options.stdinIsTTY === false)) {
    return { type: 'stdin' };
  }

  if (!trimmed) {
    throw new CliError('Give a recipe link or file. See `parsely help`.', EXIT_CODES.usage);
  }

  if (trimmed.includes(PARSELY_API_KEY_PREFIX)) {
    throw new Error('That looks like a Parsely API key, not a recipe. Run `parsely login` to use it.');
  }

  // Handle file: URIs as local files — never rewrite to https://.
  if (/^file:/i.test(trimmed)) {
    let filePath: string;
    try {
      filePath = fileURLToPath(trimmed);
    } catch {
      throw new Error(`Invalid file URI: ${trimmed}`);
    }
    return buildLocalFileClassification(filePath, exists);
  }

  // Handle data: URIs as inline multimodal payloads — never rewrite to https://.
  if (/^data:/i.test(trimmed)) {
    return parseDataUri(trimmed);
  }

  // Explicit http(s) URLs.
  if (/^https?:\/\//i.test(trimmed)) {
    const normalized = normalizeRecipeUrl(trimmed);
    if (!normalized) {
      throw new Error('Invalid or disallowed URL. Only public HTTP(S) recipe URLs are allowed.');
    }
    return { type: 'url', url: normalized };
  }

  // Reject any other non-http scheme (javascript:, ftp:, etc.) rather than coercing to https://.
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new Error(`Unsupported URI scheme in "${trimmed}".`);
  }

  // Check if an existing local file or an explicit local path was given BEFORE trying URL coercion.
  const resolvedCandidate = resolveUserPath(trimmed, cwd);

  if (exists(resolvedCandidate) || looksLikeLocalFilePath(trimmed)) {
    return buildLocalFileClassification(resolvedCandidate, exists);
  }

  // Otherwise, treat bare domain/path strings like `example.com/recipe` as a public HTTPS URL.
  const normalizedUrl = normalizeRecipeUrl(trimmed);
  if (!normalizedUrl) {
    throw new Error(`Could not resolve "${trimmed}" as a local file or a valid public recipe URL.`);
  }
  return { type: 'url', url: normalizedUrl };
}

function buildLocalFileClassification(
  filePath: string,
  exists: (path: string) => boolean,
): ClassifiedRecipeInput {
  if (!exists(filePath)) {
    throw new Error(`Local file not found: ${filePath}`);
  }
  const ext = extname(filePath).toLowerCase();
  const mapped = EXTENSION_MEDIA_MAP[ext];
  if (!mapped) {
    throw new Error(
      `Unsupported file extension "${ext || '(none)'}". Supported formats: .txt, .md, .html, .json, .pdf, .jpg, .png, .webp, .heic.`,
    );
  }
  return {
    type: 'file',
    path: filePath,
    kind: mapped.kind,
    mimeType: mapped.mimeType,
    filename: basename(filePath),
  };
}

export async function readStreamToBuffer(
  stream: Readable,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`Stdin input exceeds the ${Math.floor(maxBytes / 1024)} KB limit.`);
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
}

function sizeLimit(kind: MultimodalKind): { bytes: number; label: string } {
  const bytes = kind === 'image' || kind === 'pdf' ? MAX_LOCAL_BINARY_BYTES
    : kind === 'html' || kind === 'json' ? MAX_LOCAL_PAGE_BYTES : MAX_LOCAL_TEXT_BYTES;
  return { bytes, label: bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MB` : `${bytes / 1024} KB` };
}

function detectTextKindFromContent(text: string): { kind: MultimodalKind; mimeType: string } {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return { kind: 'json', mimeType: 'application/json' };
    } catch {
      // Not valid JSON; continue sniffing.
    }
  }
  if (/<!doctype\s+html|<html[\s>]|<script[^>]+application\/ld\+json/i.test(trimmed)) {
    return { kind: 'html', mimeType: 'text/html' };
  }
  if (/^#{1,6}\s+\S/m.test(trimmed) && /^[-*]\s+\S/m.test(trimmed)) {
    return { kind: 'markdown', mimeType: 'text/markdown' };
  }
  return { kind: 'text', mimeType: 'text/plain' };
}

export async function readLocalInputPayload(
  classified: Exclude<ClassifiedRecipeInput, { type: 'url' }>,
  stdinStream: Readable = process.stdin,
): Promise<MultimodalParsePayload> {
  if (classified.type === 'stdin') {
    const buffer = await readStreamToBuffer(stdinStream, MAX_LOCAL_PAGE_BYTES);
    if (buffer.includes(0) || buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
      throw new Error('Stdin accepts text only. Pass images and PDFs as file paths.');
    }
    const text = buffer.toString('utf8').trim();
    if (!text) {
      throw new CliError('Nothing came in on stdin. Give a recipe link or file. See `parsely help`.', EXIT_CODES.usage);
    }
    const detected = detectTextKindFromContent(text);
    const limit = sizeLimit(detected.kind);
    if (buffer.byteLength > limit.bytes) throw new Error(`Stdin input exceeds the ${limit.label} limit.`);
    return {
      kind: detected.kind,
      mimeType: detected.mimeType,
      content: text,
      filename: 'stdin',
    };
  }

  const limit = sizeLimit(classified.kind);
  if (classified.type === 'data-uri') {
    const isBinary = classified.kind === 'image' || classified.kind === 'pdf';
    if (isBinary) {
      const content = classified.isBase64
        ? classified.content
        : Buffer.from(classified.content, 'utf8').toString('base64');
      const byteLength = Buffer.from(content, 'base64').byteLength;
      if (byteLength > limit.bytes) {
        throw new Error(`Data URI payload exceeds the ${limit.label} limit.`);
      }
      return {
        kind: classified.kind,
        mimeType: classified.mimeType,
        content,
        filename: `inline.${classified.kind}`,
      };
    }

    const text = classified.isBase64
      ? Buffer.from(classified.content, 'base64').toString('utf8')
      : classified.content;
    if (Buffer.byteLength(text, 'utf8') > limit.bytes) {
      throw new Error(`Data URI text exceeds the ${limit.label} limit.`);
    }
    return {
      kind: classified.kind,
      mimeType: classified.mimeType,
      content: text,
      filename: `inline.${classified.kind}`,
    };
  }

  // Local file
  const stats = statSync(classified.path);
  const isBinary = classified.kind === 'image' || classified.kind === 'pdf';
  if (stats.size > limit.bytes) {
    throw new Error(`File "${classified.filename}" exceeds the ${limit.label} limit.`);
  }

  if (stats.size === 0) throw new Error(`File "${classified.filename}" is empty.`);

  const raw = readFileSync(classified.path);
  return {
    kind: classified.kind,
    mimeType: classified.mimeType,
    content: isBinary ? raw.toString('base64') : raw.toString('utf8'),
    filename: classified.filename,
  };
}
