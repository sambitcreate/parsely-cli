import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  exportRecipeMarkdown,
  formatRecipeJson,
  formatRecipeMarkdown,
  fromEphemeralRecipe,
  fromMcpRecipeDetail,
} from '../src/services/recipe-format.js';

test('fromEphemeralRecipe and formatRecipeJson preserve full 22-field parity', () => {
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
      ingredientSections: ['Broth', 'Noodles'],
      instructionSections: ['Assembly'],
      video: {
        name: 'How to make Garlic Miso Ramen',
        url: 'https://example.com/video',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    { saved: true, recipeId: 'rec_ramen', isPrivate: false },
  );

  assert.equal(recipe.source, 'cloud');
  assert.equal(recipe.saved, true);
  assert.equal(recipe.recipeId, 'rec_ramen');

  const parsed = JSON.parse(formatRecipeJson(recipe)) as Record<string, unknown>;
  assert.equal(parsed.title, 'Garlic Miso Ramen');
  assert.equal(parsed.prepTime, 10);
  assert.equal(parsed.cookTime, 20);
  assert.equal(parsed.totalTime, 30);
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

  assert.equal(recipe.source, 'cookbook');
  assert.equal(recipe.saved, true);
  assert.equal(recipe.recipeId, 'rec_42');
  assert.equal(recipe.name, 'Lemon Tart');
  assert.deepEqual(recipe.recipeIngredient, ['3 lemons']);
});

test('fromMcpRecipeDetail reports the servings its ingredient amounts are for', () => {
  const recipe = fromMcpRecipeDetail({
    recipeId: 'r1', title: 'Soup', description: null, imageUrl: null, folderId: null,
    isFavorite: false, isPinned: false, selectedServings: 8, totalTimeMinutes: null, tags: [],
    createdAt: 1, updatedAt: 1, sourceUrl: null, prepTimeMinutes: null, cookTimeMinutes: null,
    servings: 4, ingredients: [{ id: 'i1', text: '1 cup stock', checked: false }], instructions: [],
    nutrition: null, difficulty: null, truncated: true, revision: 'v1', personalNotes: 'Less salt',
  });
  assert.equal(recipe.servings, 4);
  assert.equal(JSON.parse(formatRecipeJson(recipe)).truncated, true);
  assert.match(formatRecipeMarkdown(recipe), /## My notes\n\nLess salt/);
});

test('sections show above their own rows, and section names alone attach to nothing', () => {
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
    // As many names as steps, but not one name per step.
    ingredientSections: ['Crust'],
    instructionSections: ['Crust', 'Filling'],
  };
  const recipe = fromEphemeralRecipe(payload);

  assert.match(formatRecipeMarkdown(recipe), new RegExp([
    '## Ingredients', '', '### Crust', '', '- \\[ \\] 1 cup flour', '- \\[ \\] 1 stick butter', '',
    '### Other', '', '- \\[ \\] Cream, to serve', '',
    '## Instructions', '', '1\\. Heat the oven\\.', '', '### Crust', '', '2\\. Rub in the butter\\.', '',
  ].join('\\n')));
  const json = JSON.parse(formatRecipeJson(recipe));
  assert.deepEqual(json.ingredients.map((item: { section: string | null }) => item.section), ['Crust', 'Crust', null]);
  assert.deepEqual(json.instructions[1], { id: 'step-2', step: 2, text: 'Rub in the butter.', section: 'Crust' });
  assert.deepEqual(json.instructionSections, ['Crust', 'Filling']);

  const namesOnly = fromEphemeralRecipe({
    ...payload,
    ingredients: payload.ingredients.map(({ section: _section, ...item }) => item),
    instructions: payload.instructions.map(({ section: _section, ...step }) => step),
  });
  assert.doesNotMatch(formatRecipeMarkdown(namesOnly), /###/);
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
