import test from 'node:test';
import assert from 'node:assert/strict';
import { ParselyApiError } from '../src/utils/errors.js';
import { readingTips } from '../src/utils/reading-tips.js';

const failure = new Error('No structured recipe data was found on this page.');

test('a page read on this computer without Chrome says what would help', () => {
  const tips = readingTips(failure, { readHere: true, signedIn: false, hasChrome: false }).join(' ');
  assert.match(tips, /Install Chrome/);
  assert.match(tips, /ctrl\+l/);
});

test('nobody is told to do what they already did', () => {
  assert.doesNotMatch(readingTips(failure, { readHere: true, signedIn: false, hasChrome: true }).join(' '), /Chrome/);
  assert.doesNotMatch(readingTips(failure, { readHere: true, signedIn: true, hasChrome: false }).join(' '), /sign in/i);
});

test('input that never became a page gets no tips about pages', () => {
  assert.deepEqual(readingTips(new Error('Local file not found'), { readHere: false, signedIn: false, hasChrome: false }), []);
});

test('a limit is not blamed on the page', () => {
  assert.deepEqual(readingTips(new ParselyApiError('Too many requests.', 429), { readHere: true, signedIn: true, hasChrome: false }), []);
});
