import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import { ScrapeError } from '../src/services/scraper.js';
import { API_KEY, CTRL_C, CTRL_L, DOWN, ENTER, ESC, later, pause, startApp, UP } from './support/start-app.js';

test('the start screen lists the newest recipes, opens one, and comes back without asking again', async (t) => {
  const { server, press, see } = await startApp(t);
  await see(/Signed in[^]*Recent[^]*Miso salmon[^]*Banana bread/);
  await press(DOWN, DOWN, UP, DOWN, ENTER);
  await see(/Cookbook \/ Banana bread[^]*3 bananas/);
  await press(ESC);
  await see(/Recent[^]*Miso salmon/);
  assert.deepEqual(server.calls, ['parsely_list_recipes', 'parsely_get_recipe']);
});

test('typing searches the whole cookbook, with one request after a pause', async (t) => {
  const { server, press, see } = await startApp(t);
  await see(/Miso salmon/);
  await press(...'garlic');
  // No title or tag says garlic, so this comes from the server.
  await see(/In your cookbook[^]*Miso salmon/);
  await press(ENTER);
  await see(/Broil the salmon/);
  assert.deepEqual(server.calls, ['parsely_list_recipes', 'parsely_search_recipes', 'parsely_get_recipe']);
});

test('signing in on the start screen stores a working key and shows the cookbook', async (t) => {
  const { dir, press, see, history } = await startApp(t, { signedIn: false });
  await see(/Not signed in[^]*ctrl\+l sign in/);
  await press(CTRL_L);
  await see(/Sign in to your cookbook/);
  const wrong = `parsely_mcp_v1_${'e'.repeat(16)}_${'f'.repeat(43)}`;
  await press(wrong, ENTER);
  await see(/Parsely rejected this key\. Copy all of it/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await press('\u0015', API_KEY, ENTER);
  await see(/Signed in[^]*Recent[^]*Miso salmon/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'parsely', 'credentials.json'), 'utf8')).apiKey, API_KEY);
  assert.doesNotMatch(history(), /parsely_mcp_v1/);
});

test('keys count from the moment a screen is drawn', async (t) => {
  const { pressOnSight, see } = await startApp(t, { signedIn: false });
  await pressOnSight(/Not signed in/, CTRL_L);
  await pressOnSight(/Sign in to your cookbook/, API_KEY);
  await pressOnSight(/•{8}/, ENTER);
  await pressOnSight(/Miso salmon/, ENTER);
  await see(/Broil the salmon/);
});

test('a key pasted into the start screen signs in, and is neither shown nor searched for', async (t) => {
  const { server, press, see, history } = await startApp(t, { signedIn: false });
  await see(/Not signed in/);
  await press(API_KEY);
  await see(/Sign in with this key/);
  await press(ENTER);
  await see(/Signed in[^]*Miso salmon/);
  assert.doesNotMatch(history(), /parsely_mcp_v1/);
  assert.equal(server.calls.includes('parsely_search_recipes'), false);
});

test('a rejected PARSELY_API_KEY is explained, because a saved key would not be used', async (t) => {
  const { dir, press, see, screen } = await startApp(t, { envKey: `parsely_mcp_v1_${'e'.repeat(16)}_${'f'.repeat(43)}` });
  await see(/Not signed in[^]*Parsely rejected the key in PARSELY_API_KEY/);
  // Another key would not help, so the app does not ask for one.
  assert.doesNotMatch(screen(), /ctrl\+l/);
  await press(CTRL_L);
  await pause(30);
  assert.doesNotMatch(screen(), /Sign in to your cookbook/);
  await press(API_KEY, ENTER);
  await see(/PARSELY_API_KEY is set in your shell/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a key that was wrapped over several lines still signs in', async (t) => {
  const wrapped = `${API_KEY.slice(0, 30)}\n${API_KEY.slice(30)}`;
  for (const keys of [[wrapped, ENTER], [CTRL_L, wrapped, ENTER]]) {
    const { press, see } = await startApp(t, { signedIn: false });
    await see(/Not signed in/);
    await press(...keys);
    await see(/Signed in[^]*Miso salmon/);
  }
});

test('a recipe that cannot be read keeps the typed link for another try', async (t) => {
  const { press, see } = await startApp(t);
  await see(/Miso salmon/);
  await press('missing-recipe.md', ENTER);
  await see(/Could not get this recipe[^]*Local file not found[^]*enter try again/);
  await press(ESC);
  await see(/missing-recipe\.md[^]*Get recipe from missing-recipe\.md/);
});

test('Ctrl+C quits even when it arrives together with other keys', async (t) => {
  const { press, see, exited } = await startApp(t);
  await see(/Miso salmon/);
  await press(`x${CTRL_C}`);
  await exited;
});

test('going back while a key is checked does not sign in', async (t) => {
  const check = later();
  const { dir, press, see, screen } = await startApp(t, {
    signedIn: false, before: async (tool) => { if (tool === 'parsely_connection_status') await check.promise; },
  });
  await see(/Not signed in/);
  await press(CTRL_L, API_KEY, ENTER);
  await see(/Checking the key/);
  await press(ESC);
  await see(/Sign in to see/);
  check.resolve();
  await pause(150);
  assert.match(screen(), /Not signed in/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a typed link survives signing in, and a cleared one stays away', async (t) => {
  const { press, see, screen } = await startApp(t, { signedIn: false });
  await see(/Not signed in/);
  await press('missing.md', ENTER);
  await see(/Could not get this recipe/);
  await press(ESC, ESC, CTRL_L);
  await see(/Sign in to your cookbook/);
  await press(ESC);
  await see(/Paste a recipe link/);
  assert.doesNotMatch(screen(), /missing/);
  await press('soup.md', CTRL_L, ESC);
  await see(/Get recipe from soup\.md/);
});

test('a list that did not load can be asked for again, and does not spoil searches', async (t) => {
  let down = true;
  const { press, see } = await startApp(t, { before: async (tool) => (down && tool === 'parsely_list_recipes' ? 503 : undefined) });
  await see(/temporarily unavailable[^]*enter try again/);
  await press(...'zzz');
  await see(/Nothing saved matches "zzz"/);
  await press(ESC);
  await see(/temporarily unavailable/);
  down = false;
  await press(ENTER);
  await see(/Recent[^]*Miso salmon/);
});

test('a key that stops working while the app is open can be replaced', async (t) => {
  let status: number | undefined;
  const { press, see } = await startApp(t, { storedKey: true, before: async () => status });
  await see(/Miso salmon/);
  status = 401;
  await press(ENTER);
  await see(/rejected this API key/);
  await press(ESC);
  await see(/Not signed in[^]*ctrl\+l sign in/);
});

test('a search is sent once, also after a recipe was opened, and never when it is too long', async (t) => {
  const { server, press, see } = await startApp(t);
  await see(/Miso salmon/);
  await press('garlic');
  await see(/In your cookbook[^]*Miso salmon/);
  await press(ENTER);
  await see(/Broil/);
  await press(ESC);
  await see(/garlic[^]*In your cookbook[^]*Miso salmon/);
  await press(ESC, '1 cup flour and 2 eggs '.repeat(12));
  await see(/too long to search for/);
  await pause(400);
  assert.equal(server.calls.filter((name) => name === 'parsely_search_recipes').length, 1);
});

test('a key given as a recipe is not printed', async (t) => {
  const { see, history } = await startApp(t, { signedIn: false, props: { initialUrl: API_KEY } });
  await see(/Could not get this recipe/);
  assert.doesNotMatch(history(), /parsely_mcp_v1_c/);
});

test('scrolling, changing the colors, cancelling, and trying again work from the keyboard', async (t) => {
  // The colors can only be changed in a terminal that has them.
  const { level } = chalk;
  chalk.level = 3;
  t.after(() => { chalk.level = level; });
  let hold: Promise<void> | undefined;
  let status: number | undefined;
  const { press, see, screen } = await startApp(t, {
    before: async (tool) => {
      if (tool !== 'parsely_get_recipe') return undefined;
      await hold;
      return status;
    },
  });
  await see(/Miso salmon[^]*ctrl\+t dark/);
  await press('\u0014');
  await see(/ctrl\+t light/);
  await press(ENTER);
  await see(/Broil/);
  await press(DOWN, DOWN, DOWN);
  await see(/Rest 0\./);
  assert.doesNotMatch(screen(), /Broil/);
  await press(...'      ');
  await see(/Rest 39\./);
  await press(ESC);
  await see(/Recent/);

  const held = later();
  hold = held.promise;
  await press(ENTER);
  await see(/Opening Miso salmon/);
  await press(ESC);
  await see(/Recent/);
  held.resolve();
  await pause(50);
  assert.match(screen(), /Recent/);

  status = 503;
  await press(ENTER);
  await see(/temporarily unavailable[^]*enter try again/);
  status = undefined;
  await press(ENTER);
  await see(/Broil/);
});

const readNothing = async () => { throw new ScrapeError('No recipe data was found on this page.', 'no-recipe'); };

test('a page without a recipe says so, and does not ask a signed-in person to sign in', async (t) => {
  const { press, see, screen } = await startApp(t, {
    props: { scrapeLocalUrl: readNothing },
    parse: () => [422, { error: 'This page does not appear to be a standalone recipe.' }],
  });
  await see(/Signed in/);
  await press('https://restaurant.example.com/menu/soup', ENTER);
  await see(/Could not get this recipe[^]*standalone recipe[^]*one full recipe/);
  assert.doesNotMatch(screen(), /Sign in|Chrome/);
});

test('a signed-out person without Chrome is told once what could help, in terms of this screen', async (t) => {
  const { press, see, screen } = await startApp(t, {
    signedIn: false,
    props: { scrapeLocalUrl: async () => { throw new ScrapeError('No recipe data was found on this page.', 'no-recipe', { chromeMissing: true }); } },
  });
  await see(/Not signed in/);
  await press('https://restaurant.example.com/menu/soup', ENTER);
  await see(/No recipe data was found on this page\.[^]*Install Chrome[^]*ctrl\+l/);
  assert.doesNotMatch(screen(), /parsely login|was not found on this computer/);
});

test('too many recipes at once shows what the server says, without tips', async (t) => {
  const { press, see, screen } = await startApp(t, {
    props: { scrapeLocalUrl: readNothing },
    parse: () => [429, { error: 'Too many recipes. Try again in 10 minutes.' }],
  });
  await see(/Signed in/);
  await press('https://kitchen.example.com/soup', ENTER);
  await see(/Try again in 10 minutes/);
  assert.doesNotMatch(screen(), /\u2022/);
});

test('coming back finds the search and the place in the list again', async (t) => {
  const { server, press, see } = await startApp(t);
  for (let index = 1; index <= 9; index += 1) server.addRecipe({ title: `Pie ${index}`, ingredients: ['suet'] });
  await see(/1\/11/);
  await press('suet');
  await see(/In your cookbook[^]*1\/9[^]*Pie 1/);
  await press(DOWN, DOWN, ENTER);
  await see(/Cookbook \/ Pie 3/);
  await press(ESC);
  await see(/suet[^]*In your cookbook[^]*3\/9/);
  await press(ENTER);
  await see(/Cookbook \/ Pie 3/);
  assert.equal(server.calls.filter((name) => name === 'parsely_search_recipes').length, 1);
});

test('the marked recipe stays marked when the results of the search arrive', async (t) => {
  const { server, press, see, screen } = await startApp(t);
  await see(/Miso salmon/);
  await press('ba');
  await see(/Banana bread/);
  // Only the server knows that this one has bacon in it, and it lists it first.
  const old = { ...server.recipes.get('rec_2')!, title: 'Old pie', ingredients: ['bacon'] };
  server.recipes.delete('rec_1');
  server.recipes.set('rec_2', old);
  server.addRecipe({ recipeId: 'rec_1', title: 'Banana bread', ingredients: ['3 bananas'] });
  await see(/Old pie[^]*Banana bread/);
  await press(ENTER);
  await see(/Cookbook \//);
  assert.match(screen(), /Cookbook \/ Banana bread/);
});

test('a failed search says so and runs again with Enter', async (t) => {
  let down = true;
  const { press, see } = await startApp(t, { before: async (tool) => (down && tool === 'parsely_search_recipes' ? 503 : undefined) });
  await see(/Miso salmon/);
  await press('miso');
  await see(/Miso salmon[^]*Only recent recipes\. The search failed\./);
  await press(ESC, 'garlic');
  await see(/temporarily unavailable[^]*enter try again/);
  down = false;
  await press(ENTER);
  await see(/In your cookbook[^]*Miso salmon/);
});

test('a recipe removed elsewhere is said to be gone, and leaves the list', async (t) => {
  const { server, press, see, screen } = await startApp(t);
  await see(/Miso salmon/);
  server.recipes.delete('rec_2');
  await press(ENTER);
  await see(/no longer in your cookbook/);
  assert.doesNotMatch(screen(), /try again/);
  await press(ESC);
  await see(/Recent\s+(?:> )?Banana bread/);
});

test('arrow keys and letters that arrive together all count', async (t) => {
  const { server, press, see, screen } = await startApp(t);
  for (let index = 1; index <= 8; index += 1) server.addRecipe({ title: `Pie ${index}` });
  await see(/1\/10/);
  await press(DOWN.repeat(9));
  await see(/10\/10/);
  await press(UP + ENTER);
  await see(/Broil the salmon/);
  await press('jjj');
  await see(/Rest 0\./);
  assert.doesNotMatch(screen(), /Broil/);
  await press('kkk');
  await see(/Broil/);
  await press(DOWN.repeat(3));
  await pause(50);
  assert.doesNotMatch(screen(), /Broil/);
});

test('a dragged file is read, also when its name has a space', async (t) => {
  const { dir, press, see } = await startApp(t, { signedIn: false });
  const file = path.join(dir, 'my soup.html');
  fs.writeFileSync(file, `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Recipe', name: 'Card soup', recipeIngredient: ['1 leek'], recipeInstructions: ['Simmer.'],
  })}</script>`);
  await see(/Not signed in/);
  await press(`${file.replace(' ', '\\ ')} `);
  await see(/Get recipe from my soup\.html/);
  await press(ENTER);
  await see(/Cookbook \/ Card soup[^]*1 leek/);
});

test('a file that cannot be read gets no tips about web pages', async (t) => {
  const { dir, press, see, screen } = await startApp(t);
  fs.writeFileSync(path.join(dir, 'notes.html'), '<p>Nothing</p>');
  await see(/Miso salmon/);
  await press(path.join(dir, 'notes.html'), ENTER);
  await see(/Could not get this recipe[^]*Could not find a recipe/);
  assert.doesNotMatch(screen(), /link/);
});

test('an app that starts with a link knows who is signed in', async (t) => {
  const { see } = await startApp(t, { props: { initialUrl: 'https://kitchen.example.com/soup', scrapeLocalUrl: readNothing } });
  await see(/Signed in[^]*Could not get this recipe/);
});

test('a file that needs an account says how to sign in with the keys here', async (t) => {
  const { dir, press, see, screen } = await startApp(t, { signedIn: false });
  fs.writeFileSync(path.join(dir, 'soup.md'), '# Soup');
  await see(/Not signed in/);
  await press(path.join(dir, 'soup.md'), ENTER);
  await see(/needs an account\.\s+Press esc,\s+then ctrl\+l/);
  assert.doesNotMatch(screen(), /parsely login/);
});
