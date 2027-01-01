import test from 'node:test';
import assert from 'node:assert/strict';
import { ParselyApiError, ReadingError } from '../src/utils/errors.js';
import { readingTips } from '../src/utils/reading-tips.js';

const tips = (help: ConstructorParameters<typeof ReadingError>[1]) => readingTips(new ReadingError('Not read.', help)).join(' ');

test('each tip is given only when it can help', () => {
  assert.match(tips({ noRecipe: true }), /^Try a link that opens one full recipe[^•]*steps\.$/);
  assert.match(tips({ chromeMissing: true }), /^Install Chrome or Chromium[^.]*\.$/);
  assert.match(tips({ signedOut: true }), /^Press esc, then ctrl\+l, to sign in\./);
  assert.equal(tips({}), '');
});

test('errors that are not about reading get no tips', () => {
  assert.deepEqual(readingTips(new Error('Local file not found')), []);
  assert.deepEqual(readingTips(new ParselyApiError('Too many requests.', 429)), []);
});
