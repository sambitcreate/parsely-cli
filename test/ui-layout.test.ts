import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { Box, render } from 'ink';
import { createElement } from 'react';
import { getLandingLayout } from '../src/components/LandingScreen.js';
import {
  buildCompactFooter,
  RecipeCard,
  shouldUseCompactRecipeLayout,
  splitTitle,
} from '../src/components/RecipeCard.js';
import { getLoadingCopy, getLoadingDetail } from '../src/components/LoadingScreen.js';
import type { Recipe } from '../src/services/scraper.js';

const baseRecipe: Recipe = {
  name: 'Weeknight Pasta',
  description: 'A quick dinner.',
  prepTime: 10,
  cookTime: 20,
  totalTime: 30,
  servings: 4,
  recipeIngredient: ['pasta', 'tomatoes'],
  recipeInstructions: ['Boil pasta.', 'Make sauce.'],
  source: 'browser',
};

function renderCard(recipe: Recipe, width = 132, height = 60): string {
  const stdout = Object.assign(new PassThrough(), { columns: width, rows: height });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const card = createElement(RecipeCard, { recipe, width, height, sourceUrl: 'https://www.example.com/cake' });
  const app = render(createElement(Box, { width, height, flexDirection: 'column' }, card), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    patchConsole: false,
  });
  // Read before closing: in CI, Ink prints the frame again when it closes.
  const view = String(stdout.read());
  app.unmount();
  return view;
}

test('recipe view shows servings only when they are known', () => {
  assert.match(renderCard({ ...baseRecipe, servings: 2.5 }), /Servings[^]*2\.5/);
  assert.match(renderCard({ ...baseRecipe, servings: 2.5 }, 80, 40), /Servings +2\.5/);
  for (const width of [80, 132]) {
    assert.doesNotMatch(renderCard({ ...baseRecipe, servings: 0, source: 'cloud' }, width), /Servings|Yield/);
  }
});

test('recipe view shows the yield in words and the video', () => {
  const recipe: Recipe = {
    ...baseRecipe,
    servings: 12,
    yieldText: '12 muffins',
    video: { contentUrl: null, embedUrl: 'https://example.com/v/1' },
  };
  for (const width of [80, 132]) {
    const view = renderCard(recipe, width);
    assert.match(view, /Yield[^]*12 muffins/);
    assert.match(view, /Video[^]*https:\/\/example\.com\/v\/1/);
    assert.doesNotMatch(view, /Servings/);
    assert.match(
      renderCard({ ...recipe, servings: 20, yieldText: '2 pies' }, width),
      /Servings[^]*20[^]*Yield[^]*2 pies/,
    );
  }
});

test('long yield and description never overwrite the title on a small terminal', () => {
  const recipe: Recipe = {
    ...baseRecipe,
    name: 'Chocolate Cake',
    prepTime: 20,
    cookTime: 35,
    totalTime: 95,
    servings: 16,
    yieldText: 'one 9" x 13" sheet cake, two 9" round layers, three 8" round layers, or 2 dozen cupcakes',
    description: 'This cake is wonderfully moist and rich, and it goes together in one bowl. '.repeat(4),
  };
  for (const [width, height] of [[24, 23], [40, 23], [80, 14]] as const) {
    const lines = renderCard(recipe, width, height).split('\n').map((line) => line.trim());
    assert.deepEqual(lines.slice(0, 8), [
      'Chocolate Cake',
      'example.com',
      '',
      'Prep Time  20 min',
      'Cook Time  35 min',
      'Total Time 1h 35m',
      '',
      'Servings   16',
    ]);
    assert.match(lines[8]!, /^Yield {6}one/);
    assert.match(lines.at(-1)!, /^1\/\d+/);
  }

  const longTitle = renderCard({ ...recipe, name: 'Very '.repeat(60) }, 24, 23);
  assert.match(longTitle, /…\s+example\.com\s+Prep Time {2}20 min[^]*Servings/);
});

test('both recipe layouts show sections above their rows', () => {
  const recipe: Recipe = {
    ...baseRecipe,
    ingredientRowSections: [undefined, 'Sauce'],
    recipeInstructions: ['Boil pasta.', { section: 'Sauce', itemListElement: [{ text: 'Simmer.' }] }],
  };
  const wide = renderCard(recipe);
  assert.match(wide, /□ pasta[^]*Sauce[^]*□ tomatoes/);
  assert.match(wide, /01 +Boil pasta\.[^]*Sauce[^]*02 +Simmer\./);
  assert.match(renderCard(recipe, 80, 40), /□ pasta\s+→ Sauce\s+□ tomatoes[^]*01 Boil pasta\.\s+→ Sauce\s+02 Simmer\./);
});

test('landing layout never allocates controls wider than available width', () => {
  for (const width of [24, 30, 36, 44, 80, 120]) {
    const layout = getLandingLayout(width, 72);
    const availableWidth = Math.max(12, width - 6);

    assert.ok(layout.contentWidth <= availableWidth);
    assert.ok(layout.controlsWidth <= layout.contentWidth);
    assert.ok(layout.inputWidth >= 12);
  }
});

test('landing layout hides action badge on narrow terminals', () => {
  assert.equal(getLandingLayout(30, 7).showActionBadge, false);
  assert.equal(getLandingLayout(80, 7).showActionBadge, true);
});

test('splitTitle caps lines without returning oversized merged lines', () => {
  const lines = splitTitle(
    'Lemony Garlic Miso Chicken Pasta with Branzino Gochujang Matcha Butter Sauce and Extra Crunchy Shallots',
    18,
    3,
  );

  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.ok(Array.from(line).length <= 18);
  }
  assert.equal(lines.at(-1)?.endsWith('…'), true);
});

test('large display falls back to compact layout when recipe content exceeds height', () => {
  const longRecipe: Recipe = {
    ...baseRecipe,
    recipeIngredient: Array.from({ length: 24 }, (_, index) => `Ingredient ${index + 1} with a descriptive amount`),
    recipeInstructions: Array.from(
      { length: 18 },
      (_, index) => `Step ${index + 1} has enough detail to wrap across the instruction column on typical terminals.`,
    ),
  };

  assert.equal(
    shouldUseCompactRecipeLayout({
      width: 132,
      height: 40,
      recipe: longRecipe,
      ingredients: longRecipe.recipeIngredient ?? [],
      instructions: longRecipe.recipeInstructions as string[],
    }),
    true,
  );
});

test('large display can keep short recipes in full layout', () => {
  assert.equal(
    shouldUseCompactRecipeLayout({
      width: 132,
      height: 40,
      recipe: baseRecipe,
      ingredients: baseRecipe.recipeIngredient ?? [],
      instructions: baseRecipe.recipeInstructions as string[],
    }),
    false,
  );
});

test('medium-width display accounts for stacked sidebar height', () => {
  const recipeWithNutrition: Recipe = {
    ...baseRecipe,
    nutrition: {
      calories: '400 calories',
      fatContent: '12 g',
      proteinContent: '20 g',
      carbohydrateContent: '48 g',
      fiberContent: '6 g',
      sugarContent: '8 g',
      sodiumContent: '500 mg',
    },
  };

  assert.equal(
    shouldUseCompactRecipeLayout({
      width: 118,
      height: 34,
      recipe: recipeWithNutrition,
      ingredients: recipeWithNutrition.recipeIngredient ?? [],
      instructions: recipeWithNutrition.recipeInstructions as string[],
    }),
    true,
  );
});

test('compact footer preserves scroll affordance at very narrow widths', () => {
  assert.match(buildCompactFooter(42, 2, 7), /^3\/8/);
  assert.match(buildCompactFooter(42, 2, 7), /↑↓/u);
});

test('loading copy includes phase label and raw status detail', () => {
  const status = { phase: 'ai' as const, message: 'Asking AI fallback to recover recipe data.' };

  assert.equal(getLoadingCopy(status), 'Recovering recipe...');
  assert.equal(getLoadingDetail(status), 'Asking AI fallback to recover recipe data.');
  assert.equal(getLoadingDetail(null), '');
});

test('getLoadingDetail strips terminal escape sequences from status messages', () => {
  assert.equal(
    getLoadingDetail({ phase: 'browser', message: ' \u001b]2;title\u0007Loading \u001b[31mpage\u001b[0m ' }),
    'Loading page',
  );
});
