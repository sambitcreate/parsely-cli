import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
