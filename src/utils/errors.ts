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

/** What went wrong, in JSON errors. Scripts rely on these names, which `parsely guide` lists. */
export type ErrorCode =
  | 'error' | 'no_recipe' | 'usage' | 'not_signed_in' | 'key_rejected' | 'read_only'
  | 'not_found' | 'conflict' | 'rate_limited' | 'unavailable';

export class CliError extends Error {
  constructor(message: string, readonly exitCode: number, readonly code?: ErrorCode) {
    super(message);
    this.name = 'CliError';
  }
}

export function notSignedIn(message = 'You are not signed in.'): CliError {
  return new CliError(`${message} Run \`parsely login\` or set PARSELY_API_KEY.`, EXIT_CODES.auth, 'not_signed_in');
}

export function recipeChanged(recipeId: string): CliError {
  return new CliError(
    `The recipe changed since you read it. Run \`parsely get ${recipeId} --json\` again and redo the edit.`, EXIT_CODES.conflict,
  );
}

export const SIGN_IN_ADVICE = 'Sign in with `parsely login`, and Parsely can read more pages.';

interface ReadingHelp {
  /** The page was seen, and holds no whole recipe. */
  noRecipe?: boolean;
  /** Chrome could have helped, but is not installed. */
  chromeMissing?: boolean;
  /** Parsely could have helped. */
  signedOut?: boolean;
}

/**
 * A link or a file that nobody could read. `problem` is only what went wrong, for the app,
 * which has its own words for what can help. The message says both.
 */
export class ReadingError extends CliError {
  readonly noRecipe: boolean;
  readonly chromeMissing: boolean;
  readonly signedOut: boolean;

  constructor(
    readonly problem: string,
    { noRecipe = false, chromeMissing = false, signedOut = false }: ReadingHelp,
    /** What this computer or Parsely said. */
    readonly cause?: unknown,
  ) {
    super([
      problem,
      ...(chromeMissing
        ? ['Chrome or Chromium was not found on this computer, and some pages can only be read with it.']
        : []),
      ...(signedOut ? [SIGN_IN_ADVICE] : []),
    ].join(' '), exitCodeForError(cause), noRecipe ? 'no_recipe' : undefined);
    this.name = 'ReadingError';
    this.noRecipe = noRecipe;
    this.chromeMissing = chromeMissing;
    this.signedOut = signedOut;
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

const CODE_BY_EXIT: Record<number, ErrorCode> = {
  [EXIT_CODES.usage]: 'usage',
  [EXIT_CODES.auth]: 'key_rejected',
  [EXIT_CODES.notFound]: 'not_found',
  [EXIT_CODES.conflict]: 'conflict',
  [EXIT_CODES.temporary]: 'unavailable',
};

/** An error in the form that scripts read. */
export function describeError(error: unknown): {
  code: ErrorCode; message: string; exitCode: number; retryAfterSeconds?: number;
} {
  const exitCode = exitCodeForError(error);
  const message = error instanceof Error ? sanitizeTerminalText(error.message) : 'Unexpected error';
  const ownCode = error instanceof CliError ? error.code : undefined;
  // What Parsely answered can be behind an error about a page.
  const answer = [error, (error as Error | undefined)?.cause].find((item) => item instanceof ParselyApiError);
  const code = ownCode
    ?? (answer?.status === 429 || answer?.code === 'rate_limited' ? 'rate_limited' : undefined)
    ?? (answer?.code === 'read_only' || answer?.code === 'insufficient_scope' ? 'read_only' : undefined)
    ?? CODE_BY_EXIT[exitCode]
    ?? 'error';
  return {
    code,
    message,
    exitCode,
    ...(answer?.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: answer.retryAfterSeconds }),
  };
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
