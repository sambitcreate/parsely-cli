import test from 'node:test';
import assert from 'node:assert/strict';
import { Canvas } from '../src/ui/canvas.js';

test('writing over half of a wide character removes all of it', () => {
  const canvas = new Canvas(6, 1);
  canvas.text(0, 0, '日本語');
  canvas.text(1, 0, 'xx');
  assert.equal(canvas.toString(), ' xx 語');
});

test('a wide character that would cross the right edge is left out', () => {
  const canvas = new Canvas(3, 1);
  canvas.text(0, 0, '日本');
  assert.equal(canvas.toString(), '日');
});

test('control characters never reach the terminal, wherever the text comes from', () => {
  const canvas = new Canvas(40, 1);
  canvas.text(0, 0, 'a\u001B[31mb\u009Bc\u0007d\u202Ee\u200Bf\r\ng\th');
  const text = canvas.toRuns('light', 'plain').flat().map((run) => run.text).join('');
  assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u);
  assert.equal(text.length, 40);
});
