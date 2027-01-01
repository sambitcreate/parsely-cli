import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  exportRecipeMarkdown,
  formatRecipeListMarkdown,
  formatRecipeMarkdown,
  fromEphemeralRecipe,
  fromMcpRecipeDetail,
} from '../src/services/recipe-format.js';
import { cookbookRecipeJson, readRecipeJson } from '../src/services/recipe-json.js';

test('a recipe that was read keeps its details in JSON and Markdown', () => {
  const recipe = fromEphemeralRecipe(
    {
      id: 'ephem_1',
      title: 'Garlic Miso Ramen',
      description: 'Rich weeknight ramen.',
      prepTime: 10,
      cookTime: 20,
      totalTime: 30,
      servings: 2,
      ingredients: [
        { id: 'i1', text: '2 packs ramen noodles', checked: false },
        { id: 'i2', text: '2 tbsp white miso', checked: false },
      ],
      instructions: [
        { id: 's1', step: 1, text: 'Simmer broth with miso.' },
        { id: 's2', step: 2, text: 'Cook noodles and serve.' },
      ],
      originalUrl: 'https://example.com/ramen',
      imageUrl: 'https://example.com/ramen.jpg',
      nutrition: {
        calories: '520 kcal',
        proteinContent: '22 g',
        carbohydrateContent: '64 g',
        fatContent: '18 g',
      },
      tags: ['ramen', 'weeknight'],
      rating: 4.9,
      reviewCount: 120,
      yieldText: '2 bowls',
      yieldQuantity: 2,
      yieldUnit: 'bowls',
      video: {
        name: 'How to make Garlic Miso Ramen',
        url: 'https://example.com/video',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    { saved: true, recipeId: 'rec_ramen', isPrivate: false },
  );

  assert.equal(recipe.saved, true);
  assert.equal(recipe.recipeId, 'rec_ramen');

  const parsed = readRecipeJson(recipe);
  assert.equal(parsed.title, 'Garlic Miso Ramen');
  assert.equal(parsed.prepTimeMinutes, 10);
  assert.equal(parsed.cookTimeMinutes, 20);
  assert.equal(parsed.totalTimeMinutes, 30);
  assert.equal(parsed.servings, 2);
  assert.equal(parsed.rating, 4.9);
  assert.equal(parsed.reviewCount, 120);
  assert.equal(parsed.yieldText, '2 bowls');
  assert.deepEqual(parsed.tags, ['ramen', 'weeknight']);

  const md = formatRecipeMarkdown(recipe);
  assert.match(md, /^# Garlic Miso Ramen/m);
  assert.match(md, /- \[ \] 2 packs ramen noodles/);
  assert.match(md, /1\. Simmer broth with miso\./);
  assert.match(md, /Calories: 520 kcal/);
});

test('what a page does not say is null in JSON, not 0', () => {
  const json = readRecipeJson({ name: 'Toast', prepTime: 0, cookTime: 0, totalTime: 0, servings: 0, source: 'browser' });
  assert.deepEqual(
    [json.prepTimeMinutes, json.cookTimeMinutes, json.totalTimeMinutes, json.servings, json.createdAt, json.isPrivate],
    [null, null, null, null, null, null],
  );
});

test('fromMcpRecipeDetail converts cookbook detail to Recipe', () => {
  const recipe = fromMcpRecipeDetail({
    recipeId: 'rec_42',
    title: 'Lemon Tart',
    description: 'Bright citrus tart.',
    imageUrl: null,
    folderId: 'fol_1',
    isFavorite: true,
    isPinned: false,
    selectedServings: 8,
    totalTimeMinutes: 45,
    tags: ['dessert'],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    sourceUrl: 'https://example.com/lemon-tart',
    prepTimeMinutes: 15,
    cookTimeMinutes: 30,
    servings: 8,
    ingredients: [{ id: '1', text: '3 lemons', checked: false }],
    instructions: [{ id: '1', step: 1, text: 'Bake crust and fill.' }],
    nutrition: { calories: '310 kcal' },
    difficulty: 'medium',
    truncated: false,
    revision: 'v1',
  });

  assert.equal(recipe.saved, true);
  assert.equal(recipe.recipeId, 'rec_42');
  assert.equal(recipe.name, 'Lemon Tart');
  assert.deepEqual(recipe.recipeIngredient, ['3 lemons']);
});

test('fromMcpRecipeDetail reports the servings its ingredient amounts are for', () => {
  const detail = {
    recipeId: 'r1', title: 'Soup', description: null, imageUrl: null, folderId: null,
    isFavorite: false, isPinned: false, selectedServings: 8, totalTimeMinutes: null, tags: [],
    createdAt: 1, updatedAt: 1, sourceUrl: null, prepTimeMinutes: null, cookTimeMinutes: null,
    servings: 4, ingredients: [{ id: 'i1', text: '1 cup stock', checked: false }], instructions: [],
    nutrition: null, difficulty: null, truncated: true, revision: 'v1', personalNotes: 'Less salt',
  };
  const recipe = fromMcpRecipeDetail(detail);
  assert.equal(recipe.servings, 4);
  assert.equal(cookbookRecipeJson(detail).truncated, true);
  assert.match(formatRecipeMarkdown(recipe), /## My notes\n\nLess salt/);
});

test('sections show above their own rows', () => {
  const payload = {
    id: 'e1', title: 'Tart', prepTime: 0, cookTime: 0, totalTime: 0, servings: null, createdAt: '2026-01-01T00:00:00.000Z',
    ingredients: [
      { id: 'i1', text: '1 cup flour', checked: false, section: 'Crust' },
      { id: 'i2', text: '1 stick butter', checked: false, section: 'Crust' },
      { id: 'i3', text: 'Cream, to serve', checked: false },
    ],
    instructions: [
      { id: 's1', step: 1, text: 'Heat the oven.' },
      { id: 's2', step: 2, text: 'Rub in the butter.', section: 'Crust' },
    ],
  };
  const recipe = fromEphemeralRecipe(payload);

  assert.match(formatRecipeMarkdown(recipe), new RegExp([
    '## Ingredients', '', '### Crust', '', '- \\[ \\] 1 cup flour', '- \\[ \\] 1 stick butter', '',
    '### Other', '', '- \\[ \\] Cream, to serve', '',
    '## Instructions', '', '1\\. Heat the oven\\.', '', '### Crust', '', '2\\. Rub in the butter\\.', '',
  ].join('\\n')));
  const json = readRecipeJson(recipe);
  assert.deepEqual(json.ingredients.map((item: { section: string | null }) => item.section), ['Crust', 'Crust', null]);
  assert.deepEqual(json.instructions[1], { text: 'Rub in the butter.', section: 'Crust' });
});

test('Markdown gives servings and yield when they say different things', () => {
  const yieldOf = (servings: number, yieldText?: string) => formatRecipeMarkdown({
    name: 'Pie', prepTime: 0, cookTime: 0, totalTime: 0, servings, yieldText, source: 'browser',
  }).match(/- \*\*(?:Servings|Yield):.*/g) ?? [];

  assert.deepEqual(yieldOf(20, '2 pies'), ['- **Servings:** 20', '- **Yield:** 2 pies']);
  assert.deepEqual(yieldOf(12, '1 9x13-inch cake'), ['- **Servings:** 12', '- **Yield:** 1 9x13-inch cake']);
  assert.deepEqual(yieldOf(12, '12 muffins'), ['- **Yield:** 12 muffins']);
  assert.deepEqual(yieldOf(0, 'one 9-inch tart'), ['- **Yield:** one 9-inch tart']);
  assert.deepEqual(yieldOf(8), ['- **Servings:** 8']);
});

test('exportRecipeMarkdown never replaces an existing file', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'parsely-export-')));
  const previousCwd = process.cwd();
  try {
    process.chdir(dir);
    fs.writeFileSync('readme.md', 'mine');
    const target = exportRecipeMarkdown({ name: 'README', prepTime: 0, cookTime: 0, totalTime: 0, servings: 0, source: 'cloud' });
    assert.equal(target, path.join(dir, 'readme-2.md'));
    assert.equal(fs.readFileSync('readme.md', 'utf8'), 'mine');
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the address that Parsely gives a file is not shown as its source', () => {
  const recipe = fromEphemeralRecipe({
    id: 'e1', title: 'Chili', prepTime: 0, cookTime: 0, totalTime: 0, servings: null, createdAt: '2026-01-01T00:00:00.000Z',
    ingredients: [], instructions: [], originalUrl: 'parsely-cli://capture/0123456789abcdef',
  });
  assert.equal(readRecipeJson(recipe).sourceUrl, null);
  assert.doesNotMatch(formatRecipeMarkdown(recipe), /Source|parsely-cli/);
});

test('text from a page cannot become HTML, a link or an image in Markdown', () => {
  const markdown = formatRecipeMarkdown({
    name: 'Cake <img src=x>',
    description: '![x](https://track.example/p.png) and [click](javascript:alert(1)) or \\[two](https://a.example)',
    prepTime: 0, cookTime: 0, totalTime: 0, servings: 0,
    recipeIngredient: ['<script>alert(1)</script>', '[salt][1]', '1 cup sugar [optional]', 'Bake < 5 min'],
    ingredientRowSections: ['<b>Top</b>'],
    recipeInstructions: ['Mix.'],
    tags: ['<i>sweet'],
    notes: '[1]: https://a.example\n<!-- hidden',
    nutrition: { calories: '<u>9' },
    source: 'browser',
  });
  const list = formatRecipeListMarkdown([{
    recipeId: 'rec_1', title: '![x](https://track.example/p.png) <img src=x>', isFavorite: true, isPinned: false,
  }] as CookbookRecipeSummary[]);
  // A backslash before each of these makes a Markdown reader show it as it is.
  const live = (markdown + list).replace(/\\./g, '');
  assert.doesNotMatch(live, /<[a-z/!]/i);
  assert.doesNotMatch(live, /\[[^\]]*\][(\[:]/);
  assert.match(markdown, /- \[ \] 1 cup sugar \[optional\]\n/);
  assert.match(markdown, /- \[ \] Bake < 5 min\n/);
});
