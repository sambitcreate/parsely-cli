import test from 'node:test';
import assert from 'node:assert/strict';
import { drawError } from '../src/components/ErrorScreen.js';
import { drawLoading } from '../src/components/LoadingScreen.js';
import { drawRecipe, getScrollRange, leadingAmount, type RecipeView } from '../src/components/RecipeScreen.js';
import { drawSignIn } from '../src/components/SignInScreen.js';
import { drawStart, readTyped, type StartView } from '../src/components/StartScreen.js';
import type { CookbookRecipeSummary } from '../src/services/parsely-client.js';
import type { Recipe } from '../src/services/scraper.js';
import { Canvas } from '../src/ui/canvas.js';
import { getWidth } from '../src/utils/text-layout.js';

const baseRecipe: Recipe = {
  name: 'Weeknight Pasta',
  description: 'A quick dinner.',
  prepTime: 10,
  cookTime: 20,
  totalTime: 30,
  servings: 4,
  recipeIngredient: ['1 lb pasta', 'tomatoes'],
  recipeInstructions: ['Boil pasta.', 'Make sauce.'],
  source: 'browser',
};

function summary(title: string, fields: Partial<CookbookRecipeSummary> = {}): CookbookRecipeSummary {
  return {
    recipeId: title, title, description: null, imageUrl: null, folderId: null, isFavorite: false, isPinned: false,
    selectedServings: null, totalTimeMinutes: null, tags: [], createdAt: 1, updatedAt: 1, ...fields,
  };
}

test('a long line with a wide character under the cursor is drawn, and quickly', () => {
  const started = performance.now();
  for (const before of ['a'.repeat(52), 'a'.repeat(5000), '日'.repeat(5000)]) {
    const view = drawStart(80, 24, 'light', {
      account: 'signed-in', line: { before, after: '日本' }, typed: readTyped('soup'), recipes: [], selected: 0, loading: false,
    }).toString();
    assert.match(view, /日/);
  }
  assert.ok(performance.now() - started < 2000);
});

function start(typed: string, view: Partial<StartView> = {}, width = 96, height = 26): string {
  return drawStart(width, height, 'light', {
    account: 'signed-in', line: { before: typed, after: '' }, typed: readTyped(typed), recipes: [], selected: 0, loading: false, ...view,
  }).toString();
}

/** Every screenful of a recipe, from top to bottom. */
function pages(view: RecipeView, width: number, height: number): string[] {
  const { room, maxOffset } = getScrollRange(width, height, view);
  const offsets = Array.from({ length: Math.ceil(maxOffset / room) + 1 }, (_, page) => Math.min(page * room, maxOffset));
  return offsets.map((offset) => drawRecipe(width, height, 'light', { ...view, offset }).toString());
}

const awkward: Recipe = {
  ...baseRecipe,
  name: 'Grandma\u2019s \u2665 日本のカレーライス with Kellogg\u2019s\u00ae and 👨‍👩‍👧 love',
  description: 'Crème brûlée, 🍝 and 1\u00bd things. '.repeat(6),
  tags: ['Dinner', '日本'],
  recipeIngredient: ['1 ½ cups 小麦粉', '🍝 to taste', 'a'.repeat(90)],
  video: { contentUrl: 'https://example.com/a/very/long/address/that/does/not/fit/on/one/line.mp4' },
};

test('every screen fills its rows exactly, whatever the size and the characters', () => {
  const recipes = [summary(awkward.name!, { isFavorite: true, tags: ['日本のカレーライス料理'], totalTimeMinutes: 65 }), summary('Soup')];
  const notice = { tone: 'error' as const, message: 'This API key is read-only. '.repeat(8) };
  for (const width of [1, 8, 24, 54, 64, 83, 84, 96, 200]) {
    for (const height of [1, 4, 9, 16, 24, 60]) {
      const view = { account: 'signed-in', line: { before: 'カレー\u2665', after: '👨‍👩‍👧x' }, typed: readTyped('curry'), selected: 0, loading: false } as const;
      const screens: Canvas[] = [
        drawStart(width, height, 'light', { ...view, recipes }),
        drawStart(width, height, 'light', { ...view, recipes, notice: notice.message }),
        drawStart(width, height, 'light', { ...view, recipes: [], account: 'signed-out', problem: notice.message }),
        drawStart(width, height, 'light', { ...view, recipes, typed: readTyped('https://example.com/a') }),
        drawSignIn(width, height, 'dark', { account: 'signed-out', line: view.line, problem: notice.message, keysPage: 'https://parsely.us/settings/api-keys' }),
        drawLoading(width, height, 'dark', { account: 'signed-in', title: `Opening ${awkward.name}`, detail: 'Reading' }),
        drawError(width, height, 'dark', { account: 'checking', message: notice.message, tips: ['Try again.'] }),
        drawRecipe(width, height, 'light', { recipe: awkward, notice }),
      ];
      screens.forEach((canvas, index) => {
        const rows = canvas.toRuns('light', 'fade').map((runs) => runs.map((run) => run.text).join(''));
        assert.equal(rows.length, height);
        for (const row of rows) assert.equal(getWidth(row), width, `screen ${index} at ${width}x${height}: "${row}"`);
      });
    }
  }
});

test('the key field and what is wrong with a key stay in view in low windows', () => {
  const problem = 'Invalid Parsely API key format. Expected a key starting with "parsely_mcp_v1_".';
  const line = { before: 'wrong', after: '' };
  const draw = (width: number, height: number) => drawSignIn(width, height, 'light', {
    account: 'signed-out', line, problem, keysPage: 'https://parsely.us/settings/api-keys',
  }).toString();
  for (const [width, height] of [[60, 14], [44, 16], [40, 12], [80, 11], [96, 24]] as const) {
    const screen = draw(width, height);
    assert.match(screen, /Sign in to your cookbook[^]*\u2022{5}[^]*Invalid Parsely API key\s+format/, `${width}x${height}`);
    if (width > 40) assert.match(screen.replace(/\s+/g, ' '), /starting with "parsely_mcp_v1_"\.[^]*esc back/, `${width}x${height}`);
  }
  assert.match(draw(30, 8), /\u2022{5}[^]*Invalid Parsely/);
  assert.match(draw(96, 24), /Make a key with Full access[^]*parsely\.us\/settings/);
});

test('what happened to a recipe that was left is told in full, in low windows too', () => {
  const recipes = Array.from({ length: 9 }, (_, index) => summary(`Recipe ${index + 1}.`));
  const notice = 'Grandmother\u2019s extraordinarily\u2026 was not saved. Your cookbook is full. Upgrade to Parsely Pro to save more recipes.';
  for (const [width, height] of [[96, 26], [60, 20], [84, 16], [44, 24], [40, 12], [30, 11]] as const) {
    const screen = start('', { recipes, notice }, width, height).replace(/\s+/g, ' ');
    assert.match(screen, /was not saved\. Your cookbook/, `${width}x${height}`);
    if (width >= 40) assert.match(screen, /to save more recipes\./, `${width}x${height}`);
    if (height >= 20) assert.match(screen, /Recipe 1\./);
  }
  assert.match(start('', { recipes, notice }), /esc dismiss/);
  assert.match(start('rec', { recipes, notice }), /esc clear/);
  assert.doesNotMatch(start('', { recipes }), /dismiss/);
});

test('without background colors, the chosen recipe is marked and boxes leave no stray edges', () => {
  const canvas = drawStart(96, 26, 'light', {
    account: 'signed-in', line: { before: '', after: '' }, typed: readTyped(''), selected: 1, loading: false,
    recipes: [summary('Soup'), summary('Toast')],
  });
  for (const depth of ['plain', 'none'] as const) {
    const rows = canvas.toRuns('light', depth);
    const inverse = rows.flat().filter((run) => run.inverse).map((run) => run.text).join('');
    assert.match(inverse, /Toast/);
    assert.doesNotMatch(inverse, /Soup/);
    assert.ok(rows.flat().every((run) => run.backgroundColor === undefined && (depth === 'plain' || run.color === undefined)));
    // The rows between the logo and the shortcuts hold no half blocks.
    assert.doesNotMatch(rows.slice(7).flat().map((run) => run.text).join(''), /[\u2580\u2584]/);
  }
});

test('readTyped tells links, files, keys, and searches apart', () => {
  assert.deepEqual(readTyped('  '), { kind: 'nothing' });
  for (const search of ['tomato pasta', 'mac & cheese', 'no. 1 soup', 'chicken', '30 min. dinner']) {
    assert.deepEqual(readTyped(search), { kind: 'search', query: search });
  }
  for (const [input, from] of [
    ['https://www.seriouseats.com/best-chili', 'seriouseats.com'],
    ['seriouseats.com/best-chili?x=1', 'seriouseats.com'],
    ['~/Desktop/My recipe.pdf', 'My recipe.pdf'],
    ['notes.md', 'notes.md'],
    // The web has site endings in every script. Their hosts show in the form that browsers send.
    ['\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444/\u0440\u0435\u0446\u0435\u043f\u0442', 'xn--e1afmkfd.xn--p1ai'],
  ] as const) {
    assert.deepEqual(readTyped(input), { kind: 'recipe', input, from });
  }
  assert.deepEqual(readTyped(`parsely_mcp_v1_${'a'.repeat(16)}_b`), { kind: 'key' });
});

test('readTyped takes the link out of a pasted message', () => {
  const link = 'https://example.com/r';
  for (const text of [`Look at this ${link}`, `<${link}>`, `${link} look`, `Dinner? (${link}).`, `"${link}"!`]) {
    assert.deepEqual(readTyped(text), { kind: 'recipe', input: link, from: 'example.com' }, text);
  }
  for (const input of ['https://example.com/Soup_(food)', "https://example.com/mom's-pie"]) {
    assert.deepEqual(readTyped(`try ${input}, today`), { kind: 'recipe', input, from: 'example.com' });
  }
});

test('a dragged file is read by its real path', () => {
  assert.deepEqual(readTyped("'/no/such dir/my soup.html' "), { kind: 'recipe', input: '/no/such dir/my soup.html', from: 'my soup.html' });
});

test('the start screen says what Enter does', () => {
  const recipes = [summary('Miso salmon', { isFavorite: true, totalTimeMinutes: 25, tags: ['Dinner'] })];
  assert.match(start('', { recipes }), /Recent[^]*Miso salmon \u2665 +Dinner +25 min[^]*enter open/);
  assert.match(start('miso', { recipes }), /In your cookbook[^]*Miso salmon/);
  assert.match(start('https://example.com/a'), /\+ Get recipe from example\.com[^]*enter get/);
  assert.match(start('zzz'), /Nothing saved matches "zzz"\./);
  assert.match(start('z'), /Keep typing to search your cookbook\./);
  assert.match(start('zzz', { loading: true }), /Loading/);
  assert.match(start('zzz', { problem: 'The site is down.', canRetry: true }), /The site is down\.[^]*enter try again/);
  assert.match(start('miso', { recipes, note: 'Only recent recipes. The search failed.' }), /Miso salmon[^]*Only recent recipes\./);
  assert.doesNotMatch(start('zzz'), /enter/);
  assert.match(start('', { account: 'signed-out' }), /Not signed in[^]*Paste a recipe link[^]*ctrl\+l sign in/);
  assert.match(start('soup', { account: 'signed-out' }), /not a link\. Sign in to search/);
});

test('the way out is shown in a narrow window too', () => {
  const recipe = { ...baseRecipe, saved: true, recipeInstructions: Array.from({ length: 30 }, () => 'Stir.') };
  assert.match(drawRecipe(44, 24, 'light', { recipe }).toString(), /scroll +esc back/);
  assert.match(drawRecipe(60, 24, 'light', { recipe }).toString(), /esc back[^]*q quit/);
  assert.match(start('miso', { recipes: [summary('Miso salmon')] }, 60), /esc clear +ctrl\+c exit/);
});

test('a typed key is never shown', () => {
  const key = `parsely_mcp_v1_${'a'.repeat(16)}_${'b'.repeat(43)}`;
  assert.doesNotMatch(start(key), /parsely_mcp|aaa|bbb/);
  assert.match(start(key), /Sign in with this key/);
  const line = { before: key, after: '' };
  assert.doesNotMatch(drawSignIn(96, 26, 'light', { account: 'signed-out', line, keysPage: 'https://parsely.us/settings/api-keys' }).toString(), /parsely_mcp|aaa|bbb/);
});

test('a long list and a long line scroll to keep the choice and the cursor in view', () => {
  const recipes = Array.from({ length: 20 }, (_, index) => summary(`Recipe ${index + 1}.`));
  const view = start('', { recipes, selected: 11 });
  assert.match(view, /12\/20/);
  assert.match(view, /Recipe 12\./);
  assert.doesNotMatch(view, /Recipe 1\./);
  assert.match(start(`https://example.com/${'a'.repeat(200)}/the-end`), /aaa\/the-end/);
});

test('recipe view shows servings only when they are known', () => {
  for (const width of [54, 132]) {
    assert.match(pages({ recipe: { ...baseRecipe, servings: 2.5 } }, width, 40)[0]!, /Servings 2\.5/);
    assert.doesNotMatch(pages({ recipe: { ...baseRecipe, servings: 0 } }, width, 40)[0]!, /Servings|Yield/);
  }
});

test('recipe view shows the yield in words, the video, nutrition, and notes', () => {
  const recipe: Recipe = {
    ...baseRecipe,
    servings: 20,
    yieldText: '2 pies',
    notes: 'Freezes well.',
    tags: ['one', 'two', 'three', 'four', 'five', 'six'],
    video: { contentUrl: null, embedUrl: 'https://example.com/v/1' },
    nutrition: { calories: '400 kcal', proteinContent: '20 g' },
    personalNotes: 'Less salt.\nMore basil.',
  };
  for (const width of [54, 132]) {
    const view = pages({ recipe, from: 'example.com' }, width, 60)[0]!;
    for (const text of ['Servings 20', 'Yield 2 pies', 'https://example.com/v/1', 'Calories 400 kcal', 'Protein 20 g', 'Freezes well.', 'six', 'My notes', 'Less salt.', 'More basil.', 'example.com']) {
      assert.ok(view.includes(text), `${text} at ${width}`);
    }
  }
});

test('recipe view shows sections above their own rows', () => {
  const recipe: Recipe = {
    ...baseRecipe,
    ingredientRowSections: [undefined, 'Sauce'],
    recipeInstructions: ['Boil pasta.', { section: 'Sauce', text: 'Simmer.' }],
  };
  assert.match(pages({ recipe }, 54, 60)[0]!, /1 lb pasta[^]*Sauce[^]*tomatoes[^]*1 +Boil pasta\.[^]*Sauce[^]*2 +Simmer\./);
});

test('every word of a long recipe can be scrolled to, at any size', () => {
  const words = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
  const recipe: Recipe = {
    ...baseRecipe,
    description: words('about', 40).join(' '),
    recipeIngredient: words('item', 30),
    recipeInstructions: [words('step', 60).join(' '), words('more', 60).join(' ')],
  };
  const expected = [...words('about', 40), ...words('item', 30), ...words('step', 60), ...words('more', 60)];
  for (const [width, height] of [[24, 12], [54, 21], [96, 26], [132, 40]] as const) {
    const shown = new Set(pages({ recipe }, width, height).join(' ').split(/\s+/));
    assert.deepEqual(expected.filter((word) => !shown.has(word)), [], `${width}x${height}`);
  }
});

test('a long error stays readable next to the recipe', () => {
  const message = 'This API key is read-only. Create a key with full access in Parsely under Settings > AI apps, then run `parsely login`.';
  const view = drawRecipe(96, 26, 'light', { recipe: baseRecipe, notice: { tone: 'error', message } }).toString();
  assert.ok(view.replace(/\s+/g, ' ').includes(message));
  assert.match(view, /Cookbook \/ Weeknight Pasta/);
});

test('what is cut says so, and signing in stays possible in a short window', () => {
  const message = 'word '.repeat(200);
  const recipe = drawRecipe(44, 24, 'light', { recipe: baseRecipe, notice: { tone: 'error', message } }).toString();
  assert.match(recipe, /wor\w*\u2026/);
  assert.match(drawError(80, 15, 'light', { account: 'signed-in', message, tips: [] }).toString(), /word\u2026/);
  for (let height = 11; height < 30; height += 1) {
    const problem = 'Parsely rejected this API key. It may have been revoked. Run `parsely login` with a new key.';
    assert.match(start('', { account: 'signed-out', problem }, 80, height), /ctrl\+l sign in/, `height ${height}`);
  }
});

test('leadingAmount finds the amount and leaves the ingredient', () => {
  const amounts: Array<[string, string]> = [
    ['1 tbsp olive oil', '1 tbsp'], ['1 1/2 cups flour', '1 1/2 cups'], ['1½ cups flour', '1½ cups'], ['½ onion', '½'],
    ['2-3 basil leaves', '2-3'], ['1 to 2 tsp. salt', '1 to 2 tsp.'], ['250g butter', '250g'], ['1 (28 oz) can tomatoes', '1'],
    ['2 large eggs', '2'], ['1 garlic clove', '1'], ['Salt and pepper', ''], ['7-Up', ''], ['1% milk', ''],
  ];
  for (const [text, amount] of amounts) assert.equal(leadingAmount(text), amount, text);
});

test('the loading screen strips terminal escape sequences from status messages', () => {
  const view = drawLoading(60, 20, 'light', { account: 'checking', title: 'Getting the recipe', detail: ' \u001b]2;title\u0007Loading \u001b[31mpage\u001b[0m ' });
  assert.match(view.toString(), /Getting the recipe[^]*Loading page/);
});
