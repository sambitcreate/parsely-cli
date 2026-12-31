import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { resolveAndParseRecipe, saveDisplayedRecipe, type ParsePipelineOptions } from '../src/services/recipe-pipeline.js';
import { ScrapeError, type Recipe } from '../src/services/scraper.js';
import { describeError, exitCodeForError, ReadingError } from '../src/utils/errors.js';
import { startFakeMcpServer } from './support/fake-mcp-server.js';

const API_KEY = `parsely_mcp_v1_${'c'.repeat(16)}_${'d'.repeat(43)}`;
const LINK = 'https://kitchen.example.com/pie';

const pie: Recipe = {
  name: 'Apple pie',
  description: 'Crisp </script><!-- and sweet.',
  prepTime: 30,
  cookTime: 45,
  totalTime: 75,
  servings: 8,
  yieldText: 'Serves 8',
  recipeIngredient: ['1 pinch salt', '2 cups flour', '6 apples', '1 egg'],
  ingredientRowSections: [undefined, 'Crust', 'Filling', undefined],
  recipeInstructions: [
    'Heat the oven.\nWait.',
    { text: 'Mix.', section: 'Crust' },
    { text: 'Roll.', section: 'Crust' },
    'Bake.',
  ],
  imageUrl: 'https://kitchen.example.com/pie.jpg',
  tags: ['Dessert', 'Sweet, not sour'],
  notes: 'Serve warm.',
  rating: 4.5,
  nutrition: { calories: '300 kcal' },
  source: 'browser',
};
const noSteps: Recipe = { ...pie, recipeInstructions: [] };
const nothing = new ScrapeError('No recipe data was found on this page.', 'no-recipe');
const missing = new ScrapeError('This page does not exist (HTTP 404). Check the link.', 'missing');

const page = (data: object) => `<html><script type="application/ld+json">${JSON.stringify({ '@type': 'Recipe', ...data })}</script></html>`;
const soup = { name: 'Leek soup', recipeIngredient: ['1 leek'], recipeInstructions: [{ '@type': 'HowToStep', text: 'Simmer.' }] };

type ServerOptions = Partial<Parameters<typeof startFakeMcpServer>[0]>;

async function setUp(t: TestContext, { signedIn = true, ...serverOptions }: ServerOptions & { signedIn?: boolean } = {}) {
  const server = await startFakeMcpServer({ apiKey: API_KEY, ...serverOptions });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-pipeline-'));
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const account = {
    credentialOptions: {
      configDir: dir,
      keychainBackend: null,
      env: { PARSELY_API_URL: server.baseUrl, ...(signedIn ? { PARSELY_API_KEY: API_KEY } : {}) },
    },
  };
  return {
    server,
    dir,
    account,
    /** Reads a link or a file. `here` is what this computer finds behind the link. */
    read: (input: string, here: Recipe | Error, options: ParsePipelineOptions = {}) => resolveAndParseRecipe(input, {
      ...account,
      scrapeLocalUrl: async () => {
        if (here instanceof Error) throw here;
        return structuredClone(here);
      },
      ...options,
    }),
  };
}

async function failure(attempt: Promise<unknown>): Promise<{ message: string; exitCode: number }> {
  try {
    await attempt;
  } catch (error) {
    return { message: (error as Error).message, exitCode: exitCodeForError(error) };
  }
  return assert.fail('expected an error');
}

test('a link is read here first, shown at once, and saved as it was shown', async (t) => {
  const { server, read } = await setUp(t);
  const shown: Array<{ name?: string; saved: number }> = [];
  const result = await read(LINK, pie, {
    save: 'auto',
    onRecipe: (recipe) => shown.push({ name: recipe.name, saved: server.recipes.size }),
  });

  assert.deepEqual(shown, [{ name: 'Apple pie', saved: 0 }]);
  const [saved] = [...server.recipes.values()];
  assert.deepEqual(saved, {
    recipeId: result.recipeId,
    title: 'Apple pie',
    description: 'Crisp </script><!-- and sweet.',
    notes: 'Serve warm.',
    personalNotes: null,
    servings: 8,
    prepTimeMinutes: 30,
    cookTimeMinutes: 45,
    totalTimeMinutes: 75,
    ingredients: ['1 pinch salt', '2 cups flour', '6 apples', '1 egg'],
    instructions: ['Heat the oven. Wait.', 'Mix.', 'Roll.', 'Bake.'],
    tags: ['Dessert', 'Sweet, not sour'],
    isFavorite: false,
    isPinned: false,
    folderId: null,
    sourceUrl: LINK,
    imageUrl: 'https://kitchen.example.com/pie.jpg',
    isPrivate: true,
    version: 1,
  });

  assert.equal(result.saved, true);
  assert.equal(result.isPrivate, true);
  assert.equal(result.warning, undefined);
  assert.equal(result.recipe.recipeId, result.recipeId);
  assert.equal(result.recipe.originalUrl, LINK);
  assert.equal(result.recipe.imageUrl, 'https://kitchen.example.com/pie.jpg');
  assert.equal(result.recipe.yieldText, 'Serves 8');
  assert.equal(result.recipe.rating, 4.5);
  assert.equal(result.recipe.nutrition?.calories, '300 kcal');
  assert.deepEqual(result.recipe.ingredientRowSections, [undefined, 'Crust', 'Filling', undefined]);
  assert.deepEqual(result.recipe.recipeInstructions, [
    'Heat the oven. Wait.', { text: 'Mix.', section: 'Crust' }, { text: 'Roll.', section: 'Crust' }, 'Bake.',
  ]);
});

test('saving a link again updates the same recipe, and a folder puts it there', async (t) => {
  const { server, read } = await setUp(t);
  const folderId = server.addFolder('Baking');
  const first = await read(LINK, pie, { save: true, folder: 'baking' });
  assert.equal(first.folderId, folderId);
  const second = await read(LINK, { ...pie, name: 'Better pie' }, { save: true });
  assert.equal(second.recipeId, first.recipeId);
  assert.deepEqual([...server.recipes.values()].map(({ title, folderId: folder }) => [title, folder]), [['Better pie', folderId]]);
});

test('a complete recipe read here is not sent anywhere when it is not to be saved', async (t) => {
  const { server, read } = await setUp(t);
  const result = await read(LINK, pie);
  assert.equal(result.saved, false);
  assert.equal(result.recipe.originalUrl, LINK);
  assert.deepEqual(server.parses, []);
});

test('when this computer cannot read all of it, Parsely reads the link and saves it', async (t) => {
  for (const here of [noSteps, { ...pie, recipeIngredient: [' '] }, nothing]) {
    const { server, read } = await setUp(t, { pages: { [LINK]: page(soup) } });
    const shown: Recipe[] = [];
    const result = await read(LINK, here, { save: 'auto', onRecipe: (recipe) => shown.push(recipe) });
    assert.equal(result.recipe.name, 'Leek soup');
    assert.equal(result.saved, true);
    assert.deepEqual([...server.recipes.values()].map(({ title }) => title), ['Leek soup']);
    assert.deepEqual(shown, []);
    assert.equal(server.parses[0]!.request.html, undefined);
  }
});

test('Parsely reads a link without saving it when it is not to be saved', async (t) => {
  // A read-only key is enough for that.
  const { server, read } = await setUp(t, { pages: { [LINK]: page(soup) }, access: 'cookbook-read' });
  const result = await read(LINK, noSteps);
  assert.equal(result.recipe.name, 'Leek soup');
  assert.equal(result.saved, false);
  assert.equal(server.recipes.size, 0);
});

test('when nobody can read a link, one error gives both reasons and nothing is saved', async (t) => {
  const { server, read } = await setUp(t);
  const gone = await failure(read(LINK, missing, { save: 'auto' }));
  assert.match(gone.message, /^Could not extract recipe details[^]*This computer: This page does not exist \(HTTP 404\)\. Check the link\.$/);
  assert.equal(gone.exitCode, 1);
  const partial = await failure(read(LINK, noSteps, { save: 'auto' }));
  assert.match(partial.message, /^Could not extract[^]*This computer: The recipe has no steps\.$/);
  assert.equal(server.recipes.size, 0);

  const limited = await setUp(t, { allowance: 0 });
  const later = await failure(limited.read(LINK, nothing, { save: 'auto' }));
  assert.match(later.message, /^No recipe data was found on this page\. Parsely could not read it either: Parse limit reached\. Try again in 15 minutes\.$/);
  assert.equal(later.exitCode, 6);
});

test('a site that is down for a moment can be tried again, also when Parsely cannot reach it either', async (t) => {
  const down = new ScrapeError('The site has a problem right now (HTTP 503). Try again later.', 'unavailable', { tryLater: true });
  const cannotFetch = [400, { error: 'Failed to fetch the recipe page' }] as [number, object];
  for (const [here, answer, expected] of [
    [down, undefined, { code: 'unavailable', exitCode: 6 }],
    [down, cannotFetch, { code: 'unavailable', exitCode: 6 }],
    [missing, undefined, { code: 'error', exitCode: 1 }],
    [missing, cannotFetch, { code: 'error', exitCode: 1 }],
    [nothing, undefined, { code: 'no_recipe', exitCode: 1 }],
    [nothing, cannotFetch, { code: 'no_recipe', exitCode: 1 }],
  ] as const) {
    const { read } = await setUp(t, { parse: () => answer });
    await assert.rejects(read(LINK, here, { save: 'auto' }), (error: Error) => {
      const { code, exitCode } = describeError(error);
      assert.deepEqual({ code, exitCode }, expected, here.message);
      assert.ok(error.message.includes(here.message));
      return true;
    });
  }
});

test('an address that must not be opened is not given to Parsely either', async (t) => {
  const { server, read } = await setUp(t);
  const refused = new ScrapeError('Blocked unsafe DNS resolution.', 'blocked');
  assert.equal((await failure(read(LINK, refused, { save: 'auto' }))).message, refused.message);
  assert.deepEqual(server.parses, []);
});

test('a missing Chrome is mentioned whenever it could have helped', async (t) => {
  const withoutChrome = new ScrapeError(nothing.message, 'no-recipe', { chromeMissing: true });
  for (const [options, wording] of [
    [{ signedIn: false }, /^No recipe data was found on this page\. Chrome or Chromium was not found on this computer[^]*`parsely login`/],
    [{}, /^Could not extract[^]*This computer: No recipe data was found on this page\. Chrome or Chromium was not found[^`]*$/],
    [{ allowance: 0 }, /Try again in 15 minutes\. Chrome or Chromium was not found[^`]*$/],
  ] as Array<[Parameters<typeof setUp>[1], RegExp]>) {
    const { read } = await setUp(t, options);
    await assert.rejects(read(LINK, withoutChrome, { save: 'auto' }), (error) => {
      assert.ok(error instanceof ReadingError);
      assert.match(error.message, wording);
      assert.equal(error.chromeMissing, true);
      assert.doesNotMatch(error.problem, /Chrome|login/);
      return true;
    });
  }
});

test('a recipe with something missing is still shown when Parsely is only unavailable', async (t) => {
  const { read } = await setUp(t, { allowance: 0 });
  const result = await read(LINK, noSteps, { save: 'auto' });
  assert.equal(result.recipe.name, 'Apple pie');
  assert.equal(result.saved, false);
  assert.match(result.warning!, /has no steps[^]*Try again in 15 minutes/);
  // It must be saved, so an incomplete recipe is no use.
  assert.equal((await failure(read(LINK, noSteps, { save: true }))).exitCode, 6);
});

test('a save that fails never loses the recipe, and says what to do', async (t) => {
  for (const [options, reason, exitCode] of [
    [{ access: 'cookbook-read' }, /This key is read only\. Create one with Full access to save recipes\./, 3],
    [{ allowance: 0 }, /Try again in 15 minutes\./, 6],
    [{ parse: () => [503, { error: 'Service temporarily unavailable. Please try again.' }] }, /temporarily unavailable/, 6],
    [{ parse: () => [401, { error: 'Invalid or expired Parsely API key.' }] }, /Run `parsely login`/, 3],
    [{ parse: () => [200, { surprise: true }] }, /^This may not be saved\.[^]*could not be read|^Parsely sent an answer/, 6],
  ] as Array<[ServerOptions, RegExp, number]>) {
    const { server, read } = await setUp(t, options);
    const result = await read(LINK, pie, { save: 'auto' });
    assert.equal(result.recipe.name, 'Apple pie');
    assert.equal(result.saved, false);
    assert.match(result.warning!, /^(Not saved\.|This may not be saved\.) /);
    assert.match(result.warning!, reason);
    assert.equal(server.recipes.size, 0);

    const strict = await failure(read(LINK, pie, { save: true }));
    assert.match(strict.message, reason);
    assert.equal(strict.exitCode, exitCode);
  }
});

/** Lets the request through, and then loses the answer. */
const lose = (how: () => Response): typeof fetch => async (...args) => { await fetch(...args); return how(); };
const broken = (code: string) => (): never => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('closed'), { code }) }); };

test('a save whose answer is lost is never called "not saved"', async (t) => {
  for (const how of [
    broken('UND_ERR_SOCKET'), broken('ECONNRESET'),
    () => new Response('<h1>Bad gateway</h1>', { status: 502 }), () => new Response('', { status: 504 }),
  ]) {
    const { server, read } = await setUp(t, { pages: { [LINK]: page(soup) } });
    const fetchImpl = lose(how);
    const result = await read(LINK, pie, { save: 'auto', fetchImpl });
    assert.equal(server.recipes.size, 1);
    assert.equal(result.saved, false);
    assert.match(result.warning!, /^This may not be saved\. .+ Saving it again does not make a second copy\.$/);

    for (const here of [pie, noSteps]) {
      const strict = await failure(read(LINK, here, { save: true, fetchImpl }));
      assert.match(strict.message, /It may be saved all the same\. Saving it again does not make a second copy\.$/);
      assert.equal(strict.exitCode, 6);
    }
    // When Parsely reads the page, it saves too.
    assert.match((await read(LINK, noSteps, { save: 'auto', fetchImpl })).warning!, /^This may not be saved\. The recipe has no steps\./);
    assert.doesNotMatch((await failure(read(LINK, nothing, { fetchImpl }))).message, /saved/);
  }

  // These never reached Parsely, or got a clear answer.
  const { read } = await setUp(t);
  for (const how of [broken('ECONNREFUSED'), broken('ENOTFOUND'), () => Response.json({ error: 'internal' }, { status: 500 })]) {
    assert.match((await read(LINK, pie, { save: 'auto', fetchImpl: async () => how() })).warning!, /^Not saved\. /);
  }
});

test('a key that is not a key at all does not stop a link from being read', async (t) => {
  const { dir, server, read } = await setUp(t);
  const credentialOptions = { configDir: dir, keychainBackend: null, env: { PARSELY_API_URL: server.baseUrl, PARSELY_API_KEY: 'placeholder' } };
  const reason = /Invalid Parsely API key format/;
  const result = await read(LINK, pie, { save: 'auto', credentialOptions });
  assert.equal(result.recipe.name, 'Apple pie');
  assert.match(result.warning!, /^Not saved\. Invalid Parsely API key format/);
  assert.equal((await read(LINK, pie, { credentialOptions })).warning, undefined);
  assert.match((await read(LINK, noSteps, { credentialOptions })).warning!, /^The recipe has no steps\. Invalid Parsely/);

  const none = await failure(read(LINK, nothing, { save: 'auto', credentialOptions }));
  assert.match(none.message, /^No recipe data was found on this page\. Invalid Parsely/);
  assert.equal(none.exitCode, 1);
  const file = path.join(dir, 'notes.md');
  fs.writeFileSync(file, '# Chili');
  for (const attempt of [read(LINK, new Error('unused'), { save: true, credentialOptions }), read(file, new Error('unused'), { credentialOptions })]) {
    const refused = await failure(attempt);
    assert.match(refused.message, reason);
    assert.equal(refused.exitCode, 3);
  }
});

test('with a read-only key, Parsely still reads what this computer cannot', async (t) => {
  const { read, dir } = await setUp(t, { pages: { [LINK]: page(soup) }, access: 'cookbook-read' });
  const link = await read(LINK, noSteps, { save: 'auto' });
  assert.equal(link.recipe.name, 'Leek soup');
  assert.match(link.warning!, /^Not saved\. This key is read only/);
  const file = path.join(dir, 'notes.md');
  fs.writeFileSync(file, '# Chili\n- Beans\n1. Simmer.');
  const notes = await read(file, new Error('unused'), { save: 'auto' });
  assert.equal(notes.recipe.name, 'Chili');
  assert.match(notes.warning!, /^Not saved\. This key is read only/);
});

test('a folder that does not exist stops everything before anything is read or saved', async (t) => {
  const { server, read } = await setUp(t);
  for (const save of [true, 'auto'] as const) {
    const result = await failure(read(LINK, new Error('must not be read'), { save, folder: 'Nope' }));
    assert.match(result.message, /Folder "Nope" not found/);
    assert.equal(result.exitCode, 4);
  }
  assert.deepEqual(server.parses, []);
});

test('a folder that cannot be looked up now does not stop a link from being read', async (t) => {
  const { server, read } = await setUp(t, { before: async () => 503 });
  const result = await read(LINK, pie, { save: 'auto', folder: 'Baking' });
  assert.equal(result.recipe.name, 'Apple pie');
  assert.match(result.warning!, /^Not saved\. Parsely is temporarily unavailable/);
  assert.deepEqual(server.parses, []);
});

test('signed out, links are read here only', async (t) => {
  const { server, read } = await setUp(t, { signedIn: false });
  const complete = await read(LINK, pie, { save: 'auto' });
  assert.equal(complete.saved, false);
  assert.equal(complete.warning, undefined);
  assert.match((await read(LINK, noSteps, { save: 'auto' })).warning!, /has no steps[^]*`parsely login`/);
  const none = await failure(read(LINK, nothing));
  assert.match(none.message, /^No recipe data was found on this page\. Sign in with `parsely login`/);
  assert.equal(none.exitCode, 1);
  const slow = new ScrapeError('The page took too long to load. Try again later.', 'timeout', { tryLater: true });
  assert.equal((await failure(read(LINK, slow))).exitCode, 6);
  // An account does not help with a link that is wrong.
  assert.equal((await failure(read(LINK, missing))).message, missing.message);
  const save = await failure(read(LINK, new Error('must not be read'), { save: true }));
  assert.match(save.message, /^Saving to your cookbook needs an account\. Run `parsely login`/);
  assert.equal(save.exitCode, 3);
  assert.deepEqual(server.parses, []);
});

test('a link on stdin is read as a link', async (t) => {
  const { server, read } = await setUp(t);
  const result = await read('-', pie, { save: 'auto', stdin: Readable.from([` ${LINK}\n`]) });
  assert.equal(result.recipe.name, 'Apple pie');
  assert.equal(result.saved, true);
  assert.deepEqual([...server.recipes.values()].map(({ sourceUrl }) => sourceUrl), [LINK]);
  // A link among other words is part of the notes.
  const notes = await read('-', pie, { stdin: Readable.from([`# Chili\n- Beans\n1. See ${LINK}`]) });
  assert.equal(notes.recipe.name, 'Chili');
});

test('a recipe with something missing says that it was not saved, unless it was not to be', async (t) => {
  const { read } = await setUp(t, { signedIn: false });
  assert.match((await read(LINK, noSteps, { save: 'auto' })).warning!, /^Not saved\. The recipe has no steps\./);
  assert.match((await read(LINK, noSteps, { save: false })).warning!, /^The recipe has no steps\./);
});

test('a short wait is waited out once, for reading and for saving', async (t) => {
  let answers = 0;
  const busy: ServerOptions = {
    pages: { [LINK]: page(soup) },
    parse: () => {
      answers += 1;
      return answers % 2 === 1
        ? [202, { status: 'in_progress', error: 'This recipe is already being parsed. Please retry shortly.', retryAfter: 1 }]
        : undefined;
    },
  };
  const { server, read } = await setUp(t, busy);
  const waits: string[] = [];
  const onStatus = (message: string) => waits.push(message);
  assert.equal((await read(LINK, noSteps, { save: 'auto', onStatus })).saved, true);
  assert.ok(waits.some((message) => /Trying again in 1 second/.test(message)), waits.join('\n'));
  assert.equal((await read(LINK, pie, { save: true })).saved, true);
  assert.equal(server.parses.length, 4);
});

test('a second short wait is given to the person', async (t) => {
  const { server, read } = await setUp(t, {
    parse: () => [429, { error: 'Too many parse attempts. Please try again shortly.' }, { 'Retry-After': '1' }],
  });
  const result = await failure(read(LINK, pie, { save: true }));
  assert.equal(result.message, 'Too many parse attempts. Try again in 1 second.');
  assert.equal(result.exitCode, 6);
  assert.equal(server.parses.length, 2);
});

test('cancelling stops the wait', async (t) => {
  const { server, read } = await setUp(t, { parse: () => [202, { error: 'Busy. Please retry shortly.', retryAfter: 9 }] });
  const controller = new AbortController();
  const started = Date.now();
  await assert.rejects(read(LINK, noSteps, {
    signal: controller.signal,
    onStatus: (message) => { if (/Trying again/.test(message)) setImmediate(() => controller.abort()); },
  }));
  assert.ok(Date.now() - started < 3000);
  assert.equal(server.parses.length, 1);
});

test('cancelling stops the reading, but not a save that has started', async (t) => {
  const controller = new AbortController();
  const { server, read } = await setUp(t, { parse: async () => {
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return undefined;
  } });
  const result = await read(LINK, pie, { save: 'auto', signal: controller.signal });
  assert.equal(result.saved, true);
  assert.equal(server.recipes.size, 1);
  await assert.rejects(read(LINK, pie, { save: 'auto', signal: controller.signal }));
  assert.equal(server.parses.length, 1);
});

test('a big saved web page is read here, and only the recipe is sent', async (t) => {
  const { server, dir, read } = await setUp(t);
  const file = path.join(dir, 'soup.html');
  fs.writeFileSync(file, `${page(soup)}<!-- ${'x'.repeat(1024 * 1024)} -->`);
  const unused = new Error('unused');
  const first = await read(file, unused, { save: 'auto' });
  assert.equal(first.recipe.name, 'Leek soup');
  assert.equal(first.isPrivate, true);
  assert.equal((await read(file, unused, { save: 'auto' })).recipeId, first.recipeId, 'the same file is not saved twice');
  assert.equal(server.recipes.size, 1);

  const json = await read('-', unused, { save: true, stdin: Readable.from([JSON.stringify({ '@type': 'Recipe', description: 'No </script> here.', ...soup, name: 'Onion soup' })]) });
  assert.equal(json.recipe.name, 'Onion soup');
  assert.equal(server.recipes.size, 2);

  const count = server.parses.length;
  assert.equal((await read(file, unused)).saved, false);
  assert.equal(server.parses.length, count, 'nothing is sent when it is not to be saved');
});

test('a link that leads to another page is saved with the address of that page', async (t) => {
  const { server, account, read } = await setUp(t);
  const here = { ...pie, originalUrl: LINK };
  const saved = await read('https://short.example.com/x', here, { save: 'auto' });
  assert.equal(server.recipes.get(saved.recipeId!)?.sourceUrl, LINK);

  const { recipe, classified } = await read('https://short.example.com/x', here);
  await saveDisplayedRecipe({ recipe, classified }, account);
  assert.equal(server.recipes.size, 1);
});

test('Parsely counts the same servings as this computer', async (t) => {
  const { server, dir, read } = await setUp(t);
  for (const [recipeYield, servings, yieldText] of [
    ['1 loaf, 10 servings', 10, '10 servings (1 loaf, 10 servings)'],
    ['Makes 2 dozen', 24, '24 servings (Makes 2 dozen)'],
    [['Makes 1 pie', '8 servings'], 8, '8 servings (Makes 1 pie)'],
    ['Serves 4 to 6', 4, 'Serves 4 to 6'],
  ] as const) {
    const file = path.join(dir, 'pie.html');
    fs.writeFileSync(file, page({ ...soup, recipeYield }));
    const { recipe, recipeId } = await read(file, new Error('unused'), { save: true });
    assert.deepEqual([recipe.servings, recipe.yieldText], [servings, yieldText]);
    assert.equal(server.recipes.get(recipeId!)?.servings, servings);
  }
});

test('the tags, rating, notes and serving size of a page are saved with the recipe', async (t) => {
  const { server, dir, read } = await setUp(t);
  const file = path.join(dir, 'soup.html');
  fs.writeFileSync(file, `${page({
    ...soup, keywords: 'leek, Winter', recipeCategory: ['Soup', 'winter'], recipeCuisine: 'French',
    aggregateRating: { ratingValue: '4,6', ratingCount: '1,204' }, nutrition: { calories: '90 kcal', servingSize: '1 bowl' },
  })}<div class="wprm-recipe-notes-container"><h3>Notes</h3><div class="wprm-recipe-notes">
    <p>Freezes <b>well</b>.</p><ol><li>Wash the leek.</li><li>Dry it.</li></ol><script>track()</script></div></div>`);
  const { recipe, recipeId } = await read(file, new Error('unused'), { save: true });

  assert.deepEqual(server.recipes.get(recipeId!)?.tags, ['leek', 'Winter', 'Soup', 'French']);
  assert.equal(server.recipes.get(recipeId!)?.notes, 'Freezes well.\n1. Wash the leek.\n2. Dry it.');
  assert.equal(recipe.notes, server.recipes.get(recipeId!)?.notes, 'what is printed is what was saved');
  assert.equal(recipe.rating, 4.6);
  assert.equal(recipe.nutrition?.servingSize, '1 bowl');
});

test('files this computer cannot read go to Parsely, up to its limit', async (t) => {
  const { server, dir, read } = await setUp(t);
  const unused = new Error('unused');
  const file = (name: string, text: string) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const notes = await read(file('chili.md', '# Chili\n- Beans\n1. Simmer.'), unused, { save: 'auto' });
  assert.equal(notes.saved, true);
  assert.equal([...server.recipes.values()][0]!.title, 'Chili');

  const page = await failure(read(file('news.html', `<html>${'x'.repeat(300 * 1024)}`), unused, { save: 'auto' }));
  assert.match(page.message, /no complete recipe[^]*200 KB/);
  assert.match((await failure(read(file('big.txt', 'x'.repeat(300 * 1024)), unused))).message, /200 KB limit/);
  assert.match((await failure(read('-', unused, { stdin: Readable.from(['x'.repeat(300 * 1024)]) }))).message, /200 KB limit/);
  assert.equal(server.parses.length, 1);
});

test('a recipe on screen that was not saved can be saved as it is', async (t) => {
  const { server, dir, account, read } = await setUp(t, { allowance: 0 });
  const shown = await read(LINK, pie, { save: 'auto' });
  assert.equal(shown.saved, false);
  const again = failure(saveDisplayedRecipe({ recipe: shown.recipe, classified: shown.classified }, account));
  assert.match((await again).message, /Try again in 15 minutes/);

  const open = await setUp(t);
  const link = await saveDisplayedRecipe({ recipe: shown.recipe, classified: shown.classified }, open.account);
  assert.deepEqual(link, { recipeId: [...open.server.recipes.keys()][0], isPrivate: true });
  assert.equal(open.server.recipes.get(link.recipeId!)!.sourceUrl, LINK);

  const file = path.join(dir, 'chili.md');
  fs.writeFileSync(file, '# Chili\n- Beans\n1. Simmer.');
  const notes = await open.read(file, new Error('unused'));
  const saved = await saveDisplayedRecipe({ recipe: notes.recipe, classified: notes.classified }, open.account);
  assert.equal(open.server.recipes.get(saved.recipeId!)!.title, 'Chili');
  assert.equal(server.recipes.size, 0);
});
