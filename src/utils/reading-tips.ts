import { ParselyApiError } from './errors.js';

/** What to try after a link could not be read. Only things that are true and not yet done. */
export function readingTips(
  error: unknown,
  { readHere, signedIn, hasChrome }: { readHere: boolean; signedIn: boolean; hasChrome: boolean },
): string[] {
  if (readHere) {
    return [
      'Try a link that opens one full recipe, with ingredients and steps.',
      ...(hasChrome ? [] : ['Install Chrome or Chromium to read more pages on this computer.']),
      ...(signedIn ? [] : ['Press esc, then ctrl+l, to sign in. Parsely can read more pages.']),
    ];
  }
  // Parsely read the page and found no recipe. Its other errors say what to do themselves.
  return error instanceof ParselyApiError && error.status === 422
    ? ['Try a link that opens one full recipe, with ingredients and steps.']
    : [];
}
