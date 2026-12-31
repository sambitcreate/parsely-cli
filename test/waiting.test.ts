import test from 'node:test';
import assert from 'node:assert/strict';
import { ParselyClient } from '../src/services/parsely-client.js';
import { exitCodeForError, ParselyApiError } from '../src/utils/errors.js';

const apiKey = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;

/** A server that gives these answers in turn, and then a working one. */
function serverAnswers(...answers: Array<() => Response>) {
  let requests = 0;
  const client = new ParselyClient({
    apiKey,
    fetchImpl: async () => {
      requests += 1;
      return answers.shift()?.() ?? toolAnswer({ ok: true, data: { folders: [], recipes: [], recipe: { recipeId: 'rec_1' } } });
    },
  });
  return { client, requests: () => requests };
}

const toolAnswer = (result: object) => Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: result } });
const limited = (headers: Record<string, string>) => () => Response.json({ error: 'rate_limited' }, { status: 429, headers });

async function failure(attempt: Promise<unknown>): Promise<ParselyApiError> {
  const error = await attempt.then(() => undefined, (reason: unknown) => reason);
  assert.ok(error instanceof ParselyApiError);
  return error;
}

test('a cookbook read waits out a short limit once', async () => {
  const { client, requests } = serverAnswers(limited({ 'Retry-After': '1' }));
  assert.deepEqual((await client.listFolders()).folders, []);
  assert.equal(requests(), 2);

  const twice = serverAnswers(limited({ 'Retry-After': '1' }), limited({ 'Retry-After': '40' }));
  const error = await failure(twice.client.searchRecipes('soup'));
  assert.equal(error.message, 'Too many requests. Try again in 40 seconds.');
  assert.equal(twice.requests(), 2);
});

test('a longer wait is told in plain words, with exit code 6', async () => {
  for (const [seconds, words] of [[11, '11 seconds'], [150, '3 minutes'], [3600, '60 minutes'], [7000, '2 hours']] as const) {
    const { client, requests } = serverAnswers(limited({ 'Retry-After': String(seconds) }));
    const error = await failure(client.listFolders());
    assert.equal(error.message, `Too many requests. Try again in ${words}.`);
    assert.equal(error.retryAfterSeconds, seconds);
    assert.equal(exitCodeForError(error), 6);
    assert.equal(requests(), 1);
  }
});

test('a wait inside a tool answer counts too', async () => {
  const { client } = serverAnswers(() => toolAnswer({
    ok: false, error: { code: 'rate_limited', message: 'Too many cookbook requests. Try again later.', retryAfterSeconds: 90 },
  }));
  const error = await failure(client.getRecipe('rec_1'));
  assert.equal(error.message, 'Too many cookbook requests. Try again in 2 minutes.');
  assert.equal(exitCodeForError(error), 6);
});

test('a change is never sent twice, so nothing is made double', async () => {
  const recipe = { title: 'Soup', ingredients: ['1 leek'], instructions: ['Simmer.'] };
  for (const change of [
    (client: ParselyClient) => client.createRecipe(recipe),
    (client: ParselyClient) => client.createFolder('Soups'),
    (client: ParselyClient) => client.removeRecipe('rec_1'),
  ]) {
    const { client, requests } = serverAnswers(limited({ 'Retry-After': '1' }));
    assert.equal(exitCodeForError(await failure(change(client))), 6);
    assert.equal(requests(), 1);
  }
});

test('only problems that pass by themselves have exit code 6', () => {
  const code = (status: number, name?: string, wait?: number) => exitCodeForError(new ParselyApiError('x', status, name, wait));
  for (const temporary of [code(0, 'network'), code(202), code(429), code(500), code(504), code(400, 'service_unavailable'), code(400, 'conflict', 5)]) {
    assert.equal(temporary, 6);
  }
  assert.equal(code(400, 'conflict'), 5);
  assert.equal(code(401), 3);
  assert.equal(code(404, 'invalid_folder'), 4);
  assert.equal(code(422), 1);
});
