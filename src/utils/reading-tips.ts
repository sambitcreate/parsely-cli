import { ReadingError } from './errors.js';

/** What to try after a link could not be read. Only things that are true and not yet done. */
export function readingTips(error: unknown): string[] {
  if (!(error instanceof ReadingError)) return [];
  return [
    ...(error.noRecipe ? ['Try a link that opens one full recipe, with ingredients and steps.'] : []),
    ...(error.chromeMissing ? ['Install Chrome or Chromium to read more pages on this computer.'] : []),
    ...(error.signedOut ? ['Press esc, then ctrl+l, to sign in. Parsely can read more pages.'] : []),
  ];
}
