import { sanitizeTerminalText } from './helpers.js';

/** Exit codes scripts can rely on. Documented in --help and the README. */
export const EXIT_CODES = {
  error: 1,
  usage: 2,
  auth: 3,
  notFound: 4,
  conflict: 5,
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
  ) {
    super(sanitizeTerminalText(message));
    this.name = 'ParselyApiError';
  }
}

const AUTH_ERROR_CODES = ['unauthorized', 'invalid_token', 'insufficient_scope', 'credential_unavailable'];

export function exitCodeForError(error: unknown): number {
  if (error instanceof CliError) return error.exitCode;
  if (error instanceof ParselyApiError) {
    if (error.status === 401 || error.status === 403) return EXIT_CODES.auth;
    // `not_found` with HTTP 404 means the server has no CLI endpoint at all.
    if (error.code === 'invalid_folder' || (error.code === 'not_found' && error.status !== 404)) {
      return EXIT_CODES.notFound;
    }
    if (error.code === 'conflict') return EXIT_CODES.conflict;
    if (error.code && AUTH_ERROR_CODES.includes(error.code)) return EXIT_CODES.auth;
  }
  return EXIT_CODES.error;
}
