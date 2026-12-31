import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { normalizeRecipeUrl } from '../src/utils/helpers.js';
import { classifyRecipeInput, readLocalInputPayload } from '../src/utils/input.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-input-test-'));
}

test('classifyRecipeInput classifies public URLs and hostnames without breaking SSRF checks', () => {
  const explicit = classifyRecipeInput('https://www.simplyrecipes.com/recipes/guacamole/');
  assert.deepEqual(explicit, {
    type: 'url',
    url: 'https://www.simplyrecipes.com/recipes/guacamole/',
  });

  const bareHost = classifyRecipeInput('simplyrecipes.com/recipes/guacamole');
  assert.deepEqual(bareHost, {
    type: 'url',
    url: 'https://simplyrecipes.com/recipes/guacamole',
  });

  assert.throws(
    () => classifyRecipeInput('http://127.0.0.1/secret'),
    /Invalid or disallowed URL/i,
  );
  assert.throws(
    () => classifyRecipeInput('http://localhost:3000/recipe'),
    /Invalid or disallowed URL/i,
  );
});

test('local files, relative paths, file: URIs, and data: URIs are never coerced to https://', () => {
  const dir = createTempDir();
  try {
    const mdFile = path.join(dir, 'pasta.md');
    fs.writeFileSync(mdFile, '# Pasta\n- 200g pasta\n1. Boil.', 'utf8');

    const classifiedRel = classifyRecipeInput('pasta.md', { cwd: dir });
    assert.equal(classifiedRel.type, 'file');
    assert.equal(classifiedRel.path, mdFile);

    const classifiedFileUri = classifyRecipeInput(pathToFileURL(mdFile).href, { cwd: dir });
    assert.equal(classifiedFileUri.type, 'file');
    assert.equal(classifiedFileUri.path, mdFile);

    const dataUri = 'data:text/plain;base64,SGVsbG8gUmVjaXBl';
    const classifiedData = classifyRecipeInput(dataUri, { cwd: dir });
    assert.equal(classifiedData.type, 'data-uri');

    assert.equal(normalizeRecipeUrl('./missing.md'), null);
    assert.equal(normalizeRecipeUrl('../missing.txt'), null);
    assert.equal(normalizeRecipeUrl('/tmp/does-not-exist.md'), null);
    assert.equal(normalizeRecipeUrl('file:///tmp/recipe.md'), null);
    assert.equal(normalizeRecipeUrl(dataUri), null);

    assert.throws(() => classifyRecipeInput('./does-not-exist.md', { cwd: dir }), /File not found/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyRecipeInput and readLocalInputPayload handle stdin, markdown, and binary images', async () => {
  const dir = createTempDir();
  try {
    assert.deepEqual(classifyRecipeInput('-'), { type: 'stdin' });
    assert.deepEqual(classifyRecipeInput(undefined, { stdinIsTTY: false }), { type: 'stdin' });

    const stdinPayload = await readLocalInputPayload(
      { type: 'stdin' },
      Readable.from(['# Soup\n- Water\n1. Heat.\n']),
    );
    assert.equal(stdinPayload.kind, 'markdown');
    assert.equal(stdinPayload.mimeType, 'text/markdown');
    assert.match(stdinPayload.content, /# Soup/);

    const jpgPath = path.join(dir, 'dish.jpg');
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    fs.writeFileSync(jpgPath, bytes);

    const imgInput = classifyRecipeInput(jpgPath);
    assert.equal(imgInput.type, 'file');
    const imgPayload = await readLocalInputPayload(imgInput);
    assert.equal(imgPayload.kind, 'image');
    assert.equal(imgPayload.mimeType, 'image/jpeg');
    assert.equal(imgPayload.content, bytes.toString('base64'));
    assert.equal(imgPayload.filename, 'dish.jpg');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('input rejects API keys, GIFs, empty files, and binary data on stdin', async () => {
  const dir = createTempDir();
  try {
    const key = `parsely_mcp_v1_${'a'.repeat(16)}_${'b'.repeat(43)}`;
    assert.throws(
      () => classifyRecipeInput(key),
      (error: unknown) => error instanceof Error && !error.message.includes(key),
    );
    const empty = path.join(dir, 'empty.txt');
    fs.writeFileSync(empty, '');
    const emptyInput = classifyRecipeInput(empty);
    assert.equal(emptyInput.type, 'file');
    await assert.rejects(readLocalInputPayload(emptyInput), /"empty\.txt" is empty/);
    const gif = path.join(dir, 'dish.gif');
    fs.writeFileSync(gif, 'GIF89a');
    assert.throws(() => classifyRecipeInput(gif), /Unsupported file extension/);
    await assert.rejects(
      readLocalInputPayload({ type: 'stdin' }, Readable.from([Buffer.from('%PDF-1.7')])),
      /text only/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
