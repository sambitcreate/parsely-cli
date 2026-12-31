import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readDroppedPath } from '../src/utils/dropped-path.js';

test('a file dragged into the terminal is found, however the terminal writes its path', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-drop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const soup = path.join(dir, "Mom's soup (old).html");
  const odd = path.join(dir, 'a\\b.md');
  fs.writeFileSync(soup, '');
  fs.writeFileSync(odd, '');

  // Terminal and iTerm, GNOME Terminal, double quotes, and typed by hand.
  assert.equal(readDroppedPath(`${dir}/Mom\\'s\\ soup\\ \\(old\\).html `), soup);
  assert.equal(readDroppedPath(`'${dir}/Mom'\\''s soup (old).html'`), soup);
  assert.equal(readDroppedPath(`"${soup}"`), soup);
  assert.equal(readDroppedPath(soup), soup);
  assert.equal(readDroppedPath(odd), odd);
});

test('a missing file is named without the quotes, and other text stays as typed', () => {
  assert.equal(readDroppedPath("'/no/such dir/soup.md'"), '/no/such dir/soup.md');
  assert.equal(readDroppedPath('~/no\\ such\\ soup.md'), '~/no such soup.md');
  for (const text of ["mac 'n' cheese", '"quick" soup', 'C:\\Users\\me\\soup.md', 'https://example.com/a']) {
    assert.equal(readDroppedPath(text), text);
  }
});
