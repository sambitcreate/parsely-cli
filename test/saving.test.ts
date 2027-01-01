import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Recipe } from '../src/services/scraper.js';
import { API_KEY, CTRL_L, DOWN, ENTER, ESC, later, pause, soup, startApp } from './support/start-app.js';

const LINK = 'https://kitchen.example.com/soup';
const longSoup: Recipe = { ...soup, recipeInstructions: Array.from({ length: 60 }, (_, index) => `Stir ${index}.`) };
const reads = (recipe: Recipe) => async () => ({ ...recipe });

/** Holds the answer to a save until it is let go. */
function slowSave(answer?: [status: number, body: object]) {
  const wait = later();
  return { parse: async () => { await wait.promise; return answer; }, finish: () => wait.resolve() };
}

test('a link shows as soon as it was read, and says when it was saved without moving the text', async (t) => {
  const { parse, finish } = slowSave();
  const { server, press, see, screen } = await startApp(t, { parse, props: { initialUrl: LINK, scrapeLocalUrl: reads(longSoup) } });
  await see(/Soup +Saving to your cookbook\u2026[^]*1 leek/);
  await press(DOWN, DOWN, DOWN);
  const reading = screen().split('\n').slice(3, -3);
  assert.match(reading.join('\n'), /Stir 1\./);
  finish();
  await see(/\u25cf Saved to your cookbook/);
  assert.deepEqual(screen().split('\n').slice(3, -3), reading);
  const [saved] = [...server.recipes.values()].filter(({ title }) => title === 'Soup');
  assert.equal(saved?.sourceUrl, LINK);
  await press('s');
  await see(/already in your cookbook/);
  assert.equal(server.parses.length, 1);
});

test('a recipe left while it is saved is in the list afterwards', async (t) => {
  const { parse, finish } = slowSave();
  const { press, see, screen } = await startApp(t, { parse, props: { scrapeLocalUrl: reads(soup) } });
  await see(/Miso salmon/);
  await press(LINK, ENTER);
  await see(/Saving to your cookbook/);
  await press(ESC);
  await see(/Paste a link[^]*Recent[^]*Miso salmon/);
  await press(ENTER);
  await see(/Broil the salmon/);
  finish();
  await pause(100);
  assert.match(screen(), /Cookbook \/ Miso salmon[^]*Broil the salmon/);
  await press(ESC);
  await see(/Recent[^]*Soup[^]*Miso salmon/);
});

test('a recipe that Parsely read and saved is in the list too', async (t) => {
  const { server, press, see } = await startApp(t, {
    props: { scrapeLocalUrl: reads({ ...soup, recipeInstructions: [] }) },
    parse: () => {
      server.addRecipe({ title: 'Whole soup' });
      return [200, { success: true, autoSaved: true, recipeId: 'rec_9', recipe: { title: 'Whole soup', data: { ingredients: [{ text: '1 leek' }], instructions: [{ text: 'Boil.' }] } } }];
    },
  });
  await see(/Miso salmon/);
  await press(LINK, ENTER);
  await see(/Saved to your cookbook[^]*Boil\./);
  await press(ESC);
  await see(/Recent[^]*Whole soup/);
});

test('a failed save gives the reason, and s tries again', async (t) => {
  let answer: [number, object] | undefined = [500, { error: 'internal' }];
  const { server, press, see } = await startApp(t, { parse: () => answer, props: { initialUrl: LINK, scrapeLocalUrl: reads(soup) } });
  await see(/\u25cb Not saved[^]*1 leek[^]*Not saved\. Parsely could not save this recipe[^]*Press s to try again\./);
  answer = undefined;
  await press('s');
  await see(/Saved to your cookbook/);
  assert.equal([...server.recipes.values()].filter(({ title }) => title === 'Soup').length, 1);
});

test('a save without a clear answer is looked up in the cookbook', async (t) => {
  const { server, press, see } = await startApp(t, {
    props: { scrapeLocalUrl: reads(soup) },
    parse: () => {
      server.addRecipe({ title: 'Soup' });
      return [502, []];
    },
  });
  await see(/Miso salmon/);
  await press(LINK, ENTER);
  await see(/This may not be saved\.[^]*Press s to try again\./);
  await press(ESC);
  await see(/Recent[^]*Soup[^]*Miso salmon/);
});

test('a save that fails after going back is told on the start screen until Esc', async (t) => {
  const { parse, finish } = slowSave([500, { error: 'internal' }]);
  const { press, see, screen } = await startApp(t, { parse, props: { initialUrl: LINK, scrapeLocalUrl: reads(soup) } });
  await see(/Saving/);
  await press(ESC);
  await see(/Recent/);
  await press('mis');
  finish();
  await see(/Soup was not saved\. Parsely could not save this recipe/);
  await press('o');
  await see(/was not saved/);
  await press(ESC);
  await see(/was not saved/);
  await press(ESC);
  await pause(50);
  assert.doesNotMatch(screen(), /was not saved/);
});

test('a long name does not hide what happened to a recipe that was left', async (t) => {
  const { parse, finish } = slowSave([402, { error: 'Your cookbook is full. Upgrade to Parsely Pro to save more recipes.' }]);
  const name = 'Grandmother\u2019s extraordinarily long and lovingly named slow braised beef short ribs with creamy polenta';
  const { press, see } = await startApp(t, { parse, columns: 60, props: { initialUrl: LINK, scrapeLocalUrl: reads({ ...soup, name }) } });
  await see(/Saving/);
  await press(ESC);
  await see(/Recent/);
  finish();
  await see(/Grandmother\u2019s extraordinarily\S*\u2026 was not saved\.[^]*to save more\s+recipes\.[^]*esc dismiss/);
});

test('without automatic saving a recipe is saved with s only', async (t) => {
  const { server, press, see } = await startApp(t, { props: { save: false, initialUrl: LINK, scrapeLocalUrl: reads(soup) } });
  await see(/\u25cb Not saved[^]*1 leek/);
  await pause(50);
  assert.equal(server.parses.length, 0);
  await press('s');
  await see(/Saved to your cookbook/);
});

test('signed out, s signs in, comes back to the recipe, and saves it', async (t) => {
  const { server, dir, press, see, history } = await startApp(t, {
    signedIn: false, props: { initialUrl: LINK, scrapeLocalUrl: reads(soup) },
  });
  await see(/\u25cb Not saved[^]*1 leek[^]*s sign in to save/);
  await press('s');
  await see(/Sign in to save this recipe/);
  await press(ESC);
  await see(/1 leek/);
  await press(CTRL_L);
  await see(/Sign in to save this recipe/);
  await press(API_KEY, ENTER);
  await see(/Saved to your cookbook[^]*1 leek/);
  assert.equal([...server.recipes.values()].at(-1)?.sourceUrl, LINK);
  assert.equal(fs.existsSync(path.join(dir, 'parsely', 'credentials.json')), true);
  assert.doesNotMatch(history(), /parsely_mcp_v1/);
  await press(ESC);
  await see(/Signed in[^]*Recent[^]*Soup/);
});

test('signed out, a recipe without steps is read by Parsely after signing in', async (t) => {
  const { press, see } = await startApp(t, {
    signedIn: false,
    props: { initialUrl: LINK, scrapeLocalUrl: reads({ ...soup, recipeInstructions: [] }) },
    parse: () => [200, { success: true, autoSaved: true, recipeId: 'rec_9', recipe: { title: 'Soup', data: { ingredients: [{ text: '1 leek' }], instructions: [{ text: 'Boil.' }] } } }],
  });
  await see(/no steps\. Press s to sign in, and Parsely can read more\s+pages/);
  await press('s', API_KEY, ENTER);
  await see(/Saved to your cookbook[^]*Boil\./);
});

test('a read-only key is explained at sign-in and when a save needs more', async (t) => {
  const start = await startApp(t, { signedIn: false, access: 'cookbook-read' });
  await start.see(/Not signed in/);
  await start.press(CTRL_L, API_KEY, ENTER);
  await start.see(/Recent[^]*read only, and saving needs Full access\. Press\s+ctrl\+l to use another key\./);
  await start.press(CTRL_L);
  await start.see(/\u25cf Signed in[^]*Sign in to your cookbook/);
});

test('with a read-only key s asks for another key', async (t) => {
  const { press, see } = await startApp(t, {
    storedKey: true, access: 'cookbook-read', props: { initialUrl: LINK, scrapeLocalUrl: reads(soup) },
  });
  await see(/Not saved\. Your key is read only[^]*Press s to sign in\s+with another key/);
  await press('s');
  await see(/Sign in to save this recipe/);
});

test('with a read-only key from PARSELY_API_KEY, that variable is what to change', async (t) => {
  const { press, see, screen } = await startApp(t, { access: 'cookbook-read', props: { initialUrl: LINK, scrapeLocalUrl: reads(soup) } });
  await see(/Not saved\. Your key is read only[^]*Change or unset\s+PARSELY_API_KEY, then start again\./);
  assert.doesNotMatch(screen(), /sign in/);
  await press('s', CTRL_L);
  await pause(50);
  assert.doesNotMatch(screen(), /Sign in to/);
});

test('signing in with another key does not save a recipe from the cookbook again', async (t) => {
  let refuse = true;
  const { server, press, see } = await startApp(t, {
    storedKey: true, props: { initialUrl: LINK, scrapeLocalUrl: reads(soup) },
    parse: () => (refuse ? [403, { error: 'This API key is read-only. Create a read-write key to save recipes.' }] : undefined),
  });
  await see(/Not saved\. Your key is read only/);
  refuse = false;
  await press(ESC);
  await see(/Recent[^]*Miso salmon/);
  await press(ENTER);
  await see(/Broil the salmon/);
  await press(CTRL_L);
  await see(/Sign in to your cookbook/);
  await press(API_KEY, ENTER);
  await see(/Saved to your cookbook[^]*Broil the salmon/);
  await pause(50);
  assert.equal(server.parses.length, 1);
  assert.equal(server.recipes.size, 2);
});

test('the sign-in screen opens the page to make a key on', async (t) => {
  const opened: string[] = [];
  let works = true;
  const { server, press, see } = await startApp(t, {
    signedIn: false, props: { openPage: async (url) => { opened.push(url); return works; } },
  });
  const page = `${server.baseUrl}/settings/api-keys`;
  await see(/Not signed in/);
  await press(CTRL_L);
  await see(new RegExp(`Full access[^]*${page}[^]*enter open page`));
  await press(ENTER);
  await see(/open in your browser/);
  works = false;
  await press(ENTER);
  await see(/could not be opened\. Go to the address\s+above/);
  assert.deepEqual(opened, [page, page]);
  await press(API_KEY);
  await see(/enter sign in/);
});

test('c copies and e exports, and both say so without hiding whether the recipe is saved', async (t) => {
  const copied: Recipe[] = [];
  const { press, see } = await startApp(t, {
    props: { save: false, initialUrl: LINK, scrapeLocalUrl: reads(soup), onCopyRecipe: (recipe) => copied.push(recipe), onExportRecipe: () => '/tmp/soup.md' },
  });
  await see(/1 leek/);
  await press('c');
  await see(/Not saved[^]*Copied Markdown to clipboard/);
  assert.equal(copied[0]?.name, 'Soup');
  await press('e');
  await see(/Not saved[^]*Exported Markdown to \/tmp\/soup\.md/);
});

test('a file that Parsely reads but declines to save shows its reason', async (t) => {
  const { server, dir, press, see, screen } = await startApp(t, {
    parse: (_url, { save }) => [200, {
      success: true, saved: false, ...(save ? { warning: 'Your cookbook is full.' } : {}),
      recipe: { id: 'file-1', title: 'Roast chicken', ingredients: [{ text: '1 whole chicken' }], instructions: [{ text: 'Roast.' }] },
    }],
  });
  const file = path.join(dir, 'notes.md');
  fs.writeFileSync(file, '# Roast chicken');
  await see(/Miso salmon/);
  await press(file, ENTER);
  await see(/Not saved[^]*1 whole chicken[^]*Not saved\. Your cookbook is full\. Press s to try again/);
  assert.doesNotMatch(screen(), /Not saved\. Not saved/);
  await press('s');
  await pause(100);
  await see(/Your cookbook is full\./);
  assert.equal(server.parses.length, 2);
});

test('a recipe that nobody could read in full gives the reason once', async (t) => {
  const { see, screen } = await startApp(t, {
    parse: () => [503, { error: 'Parsely is down.' }],
    props: { initialUrl: LINK, scrapeLocalUrl: reads({ ...soup, recipeInstructions: [] }) },
  });
  await see(/1 leek[^]*Not saved\. The recipe has no steps\.[^]*Press s to try\s+again\./);
  assert.doesNotMatch(screen(), /Not saved\. Not saved/);
});
