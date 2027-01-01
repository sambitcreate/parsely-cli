import test from 'node:test';
import assert from 'node:assert/strict';
import { editLine, EMPTY_LINE, type Line } from '../src/ui/line-editor.js';

const line = (before: string, after = ''): Line => ({ before, after });

test('editLine types at the cursor and drops line breaks and escape codes from pasted text', () => {
  assert.deepEqual(editLine(line('ab', 'ef'), 'cd', {}), line('abcd', 'ef'));
  assert.deepEqual(editLine(EMPTY_LINE, 'https://example.com/\r\n', {}), line('https://example.com/'));
  assert.deepEqual(editLine(EMPTY_LINE, 'https://example.com/soup\rIt is great', {}), line('https://example.com/soup It is great'));
  assert.deepEqual(editLine(EMPTY_LINE, 'a\u001B[31m\tb\u0007', {}), line('a b'));
});

test('editLine moves and deletes whole characters', () => {
  const family = '👨‍👩‍👧';
  assert.deepEqual(editLine(line(`a${family}`), '', { leftArrow: true }), line('a', family));
  assert.deepEqual(editLine(line('a', `${family}b`), '', { rightArrow: true }), line(`a${family}`, 'b'));
  assert.deepEqual(editLine(line(`a${family}`, 'b'), '', { delete: true }), line('a', 'b'));
  assert.deepEqual(editLine(line('', 'b'), '', { backspace: true }), line('', 'b'));
});

test('editLine supports the usual line editing keys', () => {
  assert.deepEqual(editLine(line('ab', 'c'), 'a', { ctrl: true }), line('', 'abc'));
  assert.deepEqual(editLine(line('a', 'bc'), 'e', { ctrl: true }), line('abc'));
  assert.deepEqual(editLine(line('ab', 'c'), 'u', { ctrl: true }), line('', 'c'));
  assert.deepEqual(editLine(line('miso salmon ', 'x'), 'w', { ctrl: true }), line('miso ', 'x'));
  assert.deepEqual(editLine(line('ab'), 't', { ctrl: true }), line('ab'));
});
