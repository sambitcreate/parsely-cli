import { sanitizeTerminalText } from './helpers.js';

/** Exit codes scripts can rely on. Documented in --help and the README. */
export const EXIT_CODES = {
  error: 1,
  usage: 2,
  auth: 3,
  notFound: 4,
  conflict: 5,
  /** The same command can work later. */
  temporary: 6,
} as const;

export class CliError extends Error {
  constructor(message: string, readonly exitCode: number) {
    super(message);
    this.name = 'CliError';
  }
}

export class ParselyApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** How long to wait before asking again, when the server says so. */
    readonly retryAfterSeconds?: number,
  ) {
    super(sanitizeTerminalText(message));
    this.name = 'ParselyApiError';
  }
}

const AUTH_ERROR_CODES = ['unauthorized', 'invalid_token', 'insufficient_scope', 'credential_unavailable'];
const TEMPORARY_ERROR_CODES = ['rate_limited', 'service_unavailable'];

function isTemporary({ status, code, retryAfterSeconds }: ParselyApiError): boolean {
  // Status 0 means no answer at all, and 202 that Parsely is still reading the recipe.
  return status === 0 || status === 202 || status === 429 || status >= 500
    || retryAfterSeconds !== undefined
    || (code !== undefined && TEMPORARY_ERROR_CODES.includes(code));
}

export function exitCodeForError(error: unknown): number {
  if (error instanceof CliError) return error.exitCode;
  if (error instanceof ParselyApiError) {
    if (error.status === 401 || error.status === 403) return EXIT_CODES.auth;
    // `not_found` with HTTP 404 means the server has no CLI endpoint at all.
    if (error.code === 'invalid_folder' || (error.code === 'not_found' && error.status !== 404)) {
      return EXIT_CODES.notFound;
    }
    if (error.code && AUTH_ERROR_CODES.includes(error.code)) return EXIT_CODES.auth;
    if (isTemporary(error)) return EXIT_CODES.temporary;
    if (error.code === 'conflict') return EXIT_CODES.conflict;
  }
  return EXIT_CODES.error;
}

export function inWords(seconds: number): string {
  const [count, unit] = seconds < 90 ? [seconds, 'second']
    : seconds < 90 * 60 ? [Math.ceil(seconds / 60), 'minute']
      : [Math.ceil(seconds / 3600), 'hour'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** Replaces a closing "Please try again later." with the real wait. */
export function withWait(message: string, seconds: number | undefined): string {
  if (seconds === undefined) return message;
  return `${message.replace(/\s*(?:please )?(?:try again|retry)\b[^.]*\.?\s*$/i, '')} Try again in ${inWords(seconds)}.`.trim();
}
