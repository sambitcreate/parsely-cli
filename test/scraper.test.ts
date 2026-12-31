import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import OpenAI from 'openai';
import puppeteer from 'puppeteer-core';
import {
  buildBrowserArgs,
  OPENAI_BASE_URL,
  containsBrowserChallenge,
  createOpenAIClient,
  describeOpenAIError,
  extractRecipeFromHtml,
  findChrome,
  findRecipeJson,
  isBrowserSandboxError,
  normalizeAiRecipe,
  parseAiRecipeResponse,
  scrapeRecipe,
  tidyRecipeText,
} from '../src/services/scraper.js';
import { loadConfig } from '../src/utils/helpers.js';
import {
  safePublicFetch,
  safePublicFetchWithRedirects,
  UnsafeRedirectError,
} from '../src/utils/ssrf.js';

test('findRecipeJson returns a direct Recipe object', () => {
  const recipe = findRecipeJson([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Recipe',
      name: 'Simple Soup',
    }),
  ]);

  assert.equal(recipe?.name, 'Simple Soup');
});

test('findRecipeJson finds a Recipe inside @graph', () => {
  const recipe = findRecipeJson([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebPage', name: 'Recipe page' },
        { '@type': 'Recipe', name: 'Graph Pasta', recipeIngredient: ['pasta'] },
      ],
    }),
  ]);

  assert.equal(recipe?.name, 'Graph Pasta');
});

test('findRecipeJson ignores invalid JSON blocks', () => {
  const recipe = findRecipeJson([
    '{"@type":"Recipe",',
    JSON.stringify({ '@type': 'Recipe', name: 'Valid Recipe' }),
  ]);

  assert.equal(recipe?.name, 'Valid Recipe');
});

test('findRecipeJson skips non-object JSON-LD nodes', () => {
  const recipe = findRecipeJson([
    'null',
    JSON.stringify(['breadcrumb', null, { '@type': 'Recipe', name: 'Object Recipe' }]),
  ]);

  assert.equal(recipe?.name, 'Object Recipe');
});

test('findRecipeJson recognizes schema.org URL recipe types', () => {
  const recipe = findRecipeJson([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@type': ['https://schema.org/Recipe', 'CreativeWork'],
      name: 'Schema URL Soup',
    }),
  ]);

  assert.equal(recipe?.name, 'Schema URL Soup');
});

test('findRecipeJson tolerates non-object JSON-LD and nested recipe nodes', () => {
  const recipe = findRecipeJson([
    JSON.stringify('not schema'),
    JSON.stringify({
      '@context': 'https://schema.org',
      mainEntity: {
        '@type': 'https://schema.org/Recipe',
        name: 'Nested Noodles',
      },
    }),
  ]);

  assert.equal(recipe?.name, 'Nested Noodles');
});

test('findRecipeJson picks a complete recipe, and the first of several', () => {
  const teaser = { '@type': 'Recipe', name: 'Teaser', url: 'https://example.com/pie', image: 'https://example.com/pie.jpg' };
  const listOnly = { '@type': 'Recipe', name: 'List only', recipeIngredient: ['a', 'b', 'c', 'd', 'e'] };
  const full = {
    '@type': 'Recipe',
    name: 'Full',
    recipeIngredient: ['1 onion', '2 eggs'],
    recipeInstructions: [{ '@type': 'HowToSection', itemListElement: [{ text: 'Chop.' }, { text: 'Fry.' }] }],
  };
  const short = { ...full, recipeInstructions: 'Chop and fry.' };
  const pick = (...blocks: object[]) => findRecipeJson(blocks.map((block) => JSON.stringify(block)));

  assert.equal(pick({ '@graph': [teaser, listOnly, full] })?.name, 'Full');
  assert.equal(pick(full, { ...full, name: 'Same size' })?.name, 'Full');
  assert.equal(pick(short, { ...full, name: 'Longer' })?.name, 'Full');
  assert.deepEqual(pick(short, full), full);
  assert.equal(pick(teaser, { ...teaser, name: 'Other teaser' })?.name, 'Teaser');
});

test('extractRecipeFromHtml picks the recipe named in the page titles over longer related ones', () => {
  const block = (name: string, rows: number, steps = rows) => ({
    '@type': 'Recipe',
    name,
    recipeIngredient: Array.from({ length: rows }, (_, index) => `${index + 1} eggs`),
    recipeInstructions: Array.from({ length: steps }, (_, index) => ({ '@type': 'HowToStep', text: `Step ${index + 1}` })),
  });
  const pick = (head: string, ...graph: object[]) => extractRecipeFromHtml(
    `<head>${head}<script type="application/ld+json">${JSON.stringify({ '@graph': graph })}</script></head>`,
  );
  const title = '<title>Easy White Cheese &amp; Garlic Pizzas Recipe | Yum</title>';
  const main = block('Easy White Cheese &amp; Garlic Pizzas', 8);
  const related = {
    '@type': 'ItemList',
    itemListElement: [block('Egg and Bacon Naan Pizzas', 15), block('Roasted Garlic', 11)]
      .map((item, index) => ({ '@type': 'ListItem', position: index + 1, item })),
  };
  const name = 'Easy White Cheese & Garlic Pizzas';

  assert.equal(pick(title, main, related)?.name, name);
  assert.equal(pick('', main, related)?.name, name);
  assert.equal(pick(title, related, main)?.name, name);
  assert.equal(pick(title, block(main.name, 8, 0), related)?.name, name);
  assert.equal(pick(title, block(main.name, 0), main, related)?.recipeIngredient?.length, 8);
  assert.equal(pick(title, block(main.name, 0), related)?.name, 'Egg and Bacon Naan Pizzas');
});

test('findRecipeJson stays fast with many recipe blocks', () => {
  const recipes = [
    { '@type': 'Recipe', name: 'Soup', recipeIngredient: Array.from({ length: 20_000 }, () => 'salt'), recipeInstructions: 'Cook.' },
    ...Array.from({ length: 20_000 }, () => ({ '@type': 'Recipe' })),
  ];
  const started = performance.now();
  assert.equal(findRecipeJson([JSON.stringify(recipes)])?.name, 'Soup');
  assert.ok(performance.now() - started < 3_000);
});

test('extractRecipeFromHtml returns a browser recipe when JSON-LD exists', () => {
  const recipe = extractRecipeFromHtml(`
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "Roast Potatoes",
            "recipeIngredient": ["potatoes", "salt"]
          }
        </script>
      </head>
    </html>
  `);

  assert.equal(recipe?.name, 'Roast Potatoes');
  assert.equal(recipe?.source, 'browser');
  assert.deepEqual(recipe?.recipeIngredient, ['potatoes', 'salt']);
});

test('extractRecipeFromHtml finds the image of the recipe or of the page', () => {
  const imageOf = (image: unknown, { head = '', graph = [] as object[], url = 'https://example.com/recipes/pie/' } = {}) => (
    extractRecipeFromHtml(`<head>${head}<script type="application/ld+json">${JSON.stringify({
      '@graph': [{ '@type': 'Recipe', name: 'Pie', image }, ...graph],
    })}</script></head>`, url)?.imageUrl
  );
  const pie = 'https://example.com/pie.jpg';
  const og = '<meta property="og:image" content="https://example.com/og.jpg?w=1&amp;h=2">';

  assert.equal(imageOf(pie), pie);
  assert.equal(imageOf(['/pie.jpg', 'https://example.com/pie-4x3.jpg']), pie);
  assert.equal(imageOf({ '@type': 'ImageObject', '@id': '#a', url: pie, width: 1200 }), pie);
  assert.equal(imageOf([{ '@type': 'ImageObject', contentUrl: pie }]), pie);
  assert.equal(
    imageOf({ '@id': 'https://example.com/#primaryimage' }, {
      graph: [
        { '@type': 'WebPage', primaryImageOfPage: { '@id': 'https://example.com/#primaryimage' } },
        { '@type': 'ImageObject', '@id': 'https://example.com/#primaryimage', url: pie },
      ],
    }),
    pie,
  );
  assert.equal(imageOf(undefined, { head: og }), 'https://example.com/og.jpg?w=1&h=2');
  assert.equal(imageOf('data:image/png;base64,AAAA', { head: og }), 'https://example.com/og.jpg?w=1&h=2');
  assert.equal(imageOf('http://127.0.0.1/pie.jpg'), undefined);
  assert.equal(imageOf(undefined), undefined);
});

test('extractRecipeFromHtml accepts charset-qualified and commented JSON-LD blocks', () => {
  const recipe = extractRecipeFromHtml(`
    <html>
      <head>
        <script type="application/ld+json; charset=utf-8">
          <!--
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "Commented Cake",
            "recipeIngredient": "1 cup flour",
            "recipeInstructions": "Bake until done."
          }
          -->
        </script>
      </head>
    </html>
  `);

  assert.equal(recipe?.name, 'Commented Cake');
  assert.deepEqual(recipe?.recipeIngredient, ['1 cup flour']);
  assert.deepEqual(recipe?.recipeInstructions, ['Bake until done.']);
});

test('extractRecipeFromHtml reads JSON-LD inside CDATA and comment markers', () => {
  const recipe = '{"@type":"Recipe","name":"Wrapped [v2] Cake","recipeIngredient":["1 cup flour"]}';
  for (const script of [
    `//<![CDATA[ ${recipe} //]]>`,
    `\n//<![CDATA[\n${recipe}\n//]]>\n`,
    `<![CDATA[[${recipe}]]]>`,
    `/*<![CDATA[*/ ${recipe} /*]]>*/`,
    `<!--//--><![CDATA[//><!--\n${recipe}\n//--><!]]>`,
    `/* recipe */\n${recipe}\n/* end */`,
    `<!-- ${recipe} -->`,
    `// recipe\n${recipe}`,
  ]) {
    const html = `<script type="application/ld+json">${script}</script>`;
    assert.equal(extractRecipeFromHtml(html)?.name, 'Wrapped [v2] Cake', script);
  }
});

test('extractRecipeFromHtml normalizes encoded schema text', () => {
  const recipe = extractRecipeFromHtml(`
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "Best &amp; Bright Guac",
            "recipeIngredient": ["1 &amp; 1/2 avocados", "2 tbsp <strong>lime</strong> juice"],
            "recipeInstructions": [
              "Don&#39;t overmix the guacamole.",
              {
                "itemListElement": [
                  { "text": "Fold in <em>cilantro</em>." }
                ]
              }
            ]
          }
        </script>
      </head>
    </html>
  `);

  assert.equal(recipe?.name, 'Best & Bright Guac');
  assert.deepEqual(recipe?.recipeIngredient, ['1 & 1/2 avocados', '2 tbsp lime juice']);
  assert.deepEqual(recipe?.recipeInstructions, [
    "Don't overmix the guacamole.",
    'Fold in cilantro.',
  ]);
});

test('tidyRecipeText removes plugin leftovers and leaves ordinary text alone', () => {
  for (const [text, tidy] of [
    ['Chicken Tikka ((Classic))', 'Chicken Tikka (Classic)'],
    ['🧈 1/2 cup butter ((100g), room temperature)', '🧈 1/2 cup butter (100g), room temperature'],
    ['1 cup milk (whole))', '1 cup milk (whole)'],
    ['1 cup milk ((whole)', '1 cup milk (whole)'],
    ['1 onion (, divided)', '1 onion (divided)'],
    ['6 cloves garlic (((minced)))', '6 cloves garlic (minced)'],
    ['2x - 1 cup cream', '1 cup cream'],
    ['Whisk.\n 1x – Add 1 cup milk (3x - 700 ml).', 'Whisk. Add 1 cup milk (700 ml).'],
  ]) {
    assert.equal(tidyRecipeText(text!), tidy);
  }

  for (const text of [
    '1) Mix. 2) Bake.',
    ') Mix.',
    'Enjoy :)',
    'Enjoy :))',
    '2x-4 inch strip',
    '2x 400g tins tomatoes',
    'Fold 2x - then rest',
    '1 cup nuts (almonds (or pecans))',
  ]) {
    assert.equal(tidyRecipeText(text), text);
  }
});

test('tidyRecipeText stays fast on long runs of one character', () => {
  const started = performance.now();
  for (const run of ['\n', '\r', '\u2028', '\u2029', ' ', '(', ')', '(,', '( ', '1x - ', '\n1x']) {
    tidyRecipeText(`a${run.repeat(100_000)}b`);
  }
  assert.ok(performance.now() - started < 3_000);
});

test('extractRecipeFromHtml strips terminal escape sequences from schema text', () => {
  const recipe = extractRecipeFromHtml(`
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "\\u001b]0;owned\\u0007Fresh Pasta",
            "recipeIngredient": ["\\u001b[31m2 cups flour\\u001b[0m"],
            "recipeInstructions": ["Mix until smooth\\u001b[2J"]
          }
        </script>
      </head>
    </html>
  `);

  assert.equal(recipe?.name, 'Fresh Pasta');
  assert.deepEqual(recipe?.recipeIngredient, ['2 cups flour']);
  assert.deepEqual(recipe?.recipeInstructions, ['Mix until smooth']);
});

test('extractRecipeFromHtml strips HTML-encoded, nested, Fs, and nutrition escape sequences', () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: 'Simple Tomato Pasta\u001bc',
    description: 'Weeknight sauce &#x1b;]2;CANARY_ENTITY_TITLE&#x07; with basil',
    recipeIngredient: ['200g spaghetti &#27;[31mCANARY_DEC_ANSI&#27;[0m'],
    recipeInstructions: [
      'Boil salted water \u001b\u001b[0m]2;CANARY_NESTED_OSC\u001b\u001b[0m\\ until rolling.',
    ],
    nutrition: {
      '@type': 'NutritionInformation',
      calories: '420 kcal\u001b]2;CANARY_NUTRITION_TITLE\u0007',
      proteinContent: { value: '14g &#x1b;[31mprotein&#x1b;[0m' },
      fatContent: '\u001b]2;only-escape\u0007',
    },
  })}</script>`;

  const recipe = extractRecipeFromHtml(html);
  assert.ok(recipe);
  assert.equal(JSON.stringify(recipe).includes('\\u001b'), false);
  assert.equal(JSON.stringify(recipe).includes('\\u0007'), false);
  assert.equal(recipe.name, 'Simple Tomato Pasta');
  assert.equal(recipe.description, 'Weeknight sauce with basil');
  assert.deepEqual(recipe.recipeIngredient, ['200g spaghetti CANARY_DEC_ANSI']);
  assert.deepEqual(recipe.recipeInstructions, ['Boil salted water until rolling.']);
  assert.equal(recipe.nutrition?.calories, '420 kcal');
  assert.equal(recipe.nutrition?.proteinContent, '14g protein');
  assert.equal(recipe.nutrition?.fatContent, null);
});

test('extractRecipeFromHtml returns null nutrition when all fields are only escape sequences', () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Recipe',
    name: 'Plain Broth',
    nutrition: {
      '@type': 'NutritionInformation',
      calories: '\u001b]2;hidden\u0007',
      sodiumContent: { value: '&#x1b;[31m&#x1b;[0m' },
    },
  })}</script>`;

  const recipe = extractRecipeFromHtml(html);
  assert.ok(recipe);
  assert.equal(recipe.nutrition, null);
});

test('extractRecipeFromHtml returns null when no recipe schema exists', () => {
  assert.equal(extractRecipeFromHtml('<html><body><h1>Hello</h1></body></html>'), null);
});

test('normalizeAiRecipe handles human-readable times and numeric nutrition', () => {
  const recipe = normalizeAiRecipe({
    name: 'Snack Plate',
    prepTime: '1 hour 15 minutes',
    cookTime: '90 seconds',
    nutrition: {
      calories: 250,
      proteinContent: { value: 12 },
    },
  });

  assert.equal(recipe.prepTime, 75);
  assert.equal(recipe.cookTime, 2);
  assert.equal(recipe.totalTime, 77);
  assert.deepEqual(recipe.nutrition, {
    calories: '250',
    fatContent: null,
    proteinContent: '12',
    carbohydrateContent: null,
    fiberContent: null,
    sugarContent: null,
    sodiumContent: null,
  });
});

/** The markup WP Recipe Maker puts around an ingredient. */
const wprmGroup = (name: string, ...items: string[]) => `
  <div class="wprm-recipe-ingredient-group">
    ${name && `<h4 class="wprm-recipe-group-name wprm-recipe-ingredient-group-name">${name}</h4>`}
    <ul class="wprm-recipe-ingredients">${items.map((item) => `
      <li class="wprm-recipe-ingredient" data-uid="0"><span class="wprm-checkbox-container"><input type="checkbox"><label><span class="sr-only">▢ </span></label></span>${item}</li>`).join('')}
    </ul>
  </div>`;
const wprmCard = (...groups: string[]) => `<div class="wprm-recipe-container">
  <div class="wprm-recipe-ingredients-container"><h3 class="wprm-recipe-header">Ingredients</h3>${groups.join('')}</div></div>`;

test('extractRecipeFromHtml keeps the yield in words and the video of the recipe', () => {
  const extract = (fields: object, ...graph: object[]) => {
    const script = JSON.stringify({ '@graph': [{ '@type': 'Recipe', name: 'Muffins', ...fields }, ...graph] });
    return extractRecipeFromHtml(`<script type="application/ld+json">${script}</script>`, 'https://example.com/muffins');
  };
  const yieldOf = (recipeYield: unknown) => extract({ recipeYield })?.yieldText;

  assert.equal(yieldOf(['12', '12 muffins']), '12 muffins');
  assert.equal(yieldOf('one 9-inch tart'), 'one 9-inch tart');
  assert.equal(yieldOf(['one 9-inch tart', '8 servings']), '8 servings');
  assert.equal(yieldOf({ '@type': 'QuantitativeValue', value: 6, unitText: 'jars' }), '6 jars');
  assert.equal(yieldOf(['4']), undefined);
  assert.equal(yieldOf('1200 x 800'), undefined);

  const video = {
    '@type': 'VideoObject',
    '@id': 'https://example.com/#video',
    name: 'How to make muffins',
    thumbnailUrl: ['https://example.com/thumb.jpg'],
    contentUrl: 'http://192.168.1.2/muffins.mp4',
    embedUrl: 'https://www.youtube.com/embed/abc123?feature=oembed',
    duration: 'PT2M',
  };
  const expected = {
    name: 'How to make muffins',
    description: null,
    url: null,
    contentUrl: null,
    embedUrl: 'https://www.youtube.com/embed/abc123?feature=oembed',
    thumbnailUrl: 'https://example.com/thumb.jpg',
    duration: 'PT2M',
    uploadDate: null,
  };
  assert.deepEqual(extract({ video: [video] })?.video, expected);
  assert.deepEqual(extract({ video: { '@id': video['@id'] } }, video)?.video, expected);
  assert.equal(extract({}, video)?.video, undefined);
});

test('ingredient sections attach only when every row of the page list matches', () => {
  const recipeIngredient = ['1/2 cup butter (softened)', '2 eggs', '1 cup sugar'];
  const sectionsOf = (body: string) => {
    const script = JSON.stringify({ '@type': 'Recipe', name: 'Cake', recipeIngredient });
    const recipe = extractRecipeFromHtml(`<script type="application/ld+json">${script}</script>${body}`);
    return recipe?.ingredientRowSections;
  };
  const butter = '<span class="wprm-recipe-ingredient-amount">½</span> <span>cup</span> <span>(113 g)</span> <span>butter</span> <span>(softened)</span>';

  assert.deepEqual(
    sectionsOf(wprmCard(wprmGroup('Other cake', '1 egg')) + wprmCard(wprmGroup('', butter), wprmGroup('For the icing:', '2 eggs', '1 cup sugar'))),
    [undefined, 'For the icing', 'For the icing'],
  );
  assert.deepEqual(
    sectionsOf(`<div class="tasty-recipes-ingredients"><h3>Ingredients</h3><div class="tasty-recipes-ingredients-body">
      <p><strong>Batter</strong></p><ul><li>½ cup butter (softened)</li><li>2 eggs</li></ul>
      <h4>Icing</h4><ul><li>1 cup sugar</li></ul></div></div>`),
    ['Batter', 'Batter', 'Icing'],
  );
  assert.equal(sectionsOf(wprmCard(wprmGroup('Batter', butter, '2 eggs'))), undefined);
  assert.equal(sectionsOf(wprmCard(wprmGroup('Batter', '1 cup sugar', '2 eggs'), wprmGroup('Icing', butter))), undefined);
});

test('extractRecipeFromHtml stays fast on nested lists and repeated ids', () => {
  const depth = 2_000;
  const script = JSON.stringify([
    { '@type': 'Recipe', name: 'Soup', recipeIngredient: ['salt'], recipeInstructions: 'Cook.' },
    Object.fromEntries([['@id', '#a'], ...Array.from({ length: 10_000 }, (_, index) => [`key${index}`, 1])]),
    ...Array.from({ length: 10_000 }, () => ({ '@id': '#a', name: 'a' })),
  ]);
  const html = `<script type="application/ld+json">${script}</script>
    ${'<div class="tasty-recipes-ingredients">'.repeat(depth)}<ul>${'<li>salt</li>'.repeat(depth)}</ul>${'</div>'.repeat(depth)}`;
  const started = performance.now();
  assert.equal(extractRecipeFromHtml(html)?.name, 'Soup');
  assert.ok(performance.now() - started < 3_000);
});

test('only a HowToSection makes a step section', () => {
  const script = JSON.stringify({
    '@type': 'Recipe',
    name: 'Pie',
    recipeInstructions: [
      { '@type': 'HowToSection', name: 'Dough:', itemListElement: [{ '@type': 'HowToStep', name: 'Mix it', text: 'Mix.' }, 'Rest.'] },
      { '@type': 'HowToStep', name: 'Bake it', text: 'Bake for an hour.' },
      { '@type': 'HowToStep', name: 'Serve it', itemListElement: [{ '@type': 'HowToDirection', text: 'Slice.' }] },
    ],
  });
  const recipe = extractRecipeFromHtml(`<script type="application/ld+json">${script}</script>`);

  assert.deepEqual(recipe?.recipeInstructions, [
    { section: 'Dough', text: 'Mix it: Mix.' },
    { section: 'Dough', text: 'Rest.' },
    'Bake it: Bake for an hour.',
    'Serve it: Slice.',
  ]);
  assert.deepEqual(recipe?.instructionSections, ['Dough']);
});

const recipeFrom = (fields: object) => extractRecipeFromHtml(
  `<script type="application/ld+json">${JSON.stringify({ '@type': 'Recipe', name: 'Pie', ...fields })}</script>`,
);

test('steps are found however deep the page nests them', () => {
  const stepsOf = (recipeInstructions: unknown) => recipeFrom({ recipeInstructions })?.recipeInstructions;

  assert.deepEqual(stepsOf([{
    '@type': 'HowToSection',
    name: 'Batter',
    itemListElement: [
      { '@type': 'HowToStep', itemListElement: [{ '@type': 'HowToDirection', text: 'Mix flour.' }, { '@type': 'HowToTip', text: 'Sift it.' }] },
      { '@type': 'HowToStep', text: 'Bake.' },
    ],
  }]), [
    { section: 'Batter', text: 'Mix flour.' },
    { section: 'Batter', text: 'Sift it.' },
    { section: 'Batter', text: 'Bake.' },
  ]);
  assert.deepEqual(stepsOf([{ '@type': 'HowToStep', name: 'Boil water.' }]), ['Boil water.']);
  assert.deepEqual(stepsOf({
    '@type': 'ItemList',
    itemListElement: [{ '@type': 'ListItem', position: 1, item: { '@type': 'HowToStep', text: 'Chop.' } }],
  }), ['Chop.']);
  assert.deepEqual(stepsOf([[{ '@type': 'HowToStep', text: 'Chop.' }], ['Fry.']]), ['Chop.', 'Fry.']);

  const nested = `${'['.repeat(5_000)}"Mix."${']'.repeat(5_000)}`;
  const html = `<script type="application/ld+json">{"@type":"Recipe","name":"Pie","recipeInstructions":${nested}}</script>`;
  assert.equal(extractRecipeFromHtml(html)?.name, 'Pie');
});

test('a step keeps its heading unless the text already says it', () => {
  const step = (name: string, text: string) => (
    recipeFrom({ recipeInstructions: [{ '@type': 'HowToStep', name, text }] })?.recipeInstructions
  );

  assert.deepEqual(step('Serve immediately:', 'If making ahead, cover it.'), ['Serve immediately: If making ahead, cover it.']);
  assert.deepEqual(step('Step 2', 'Mix.'), ['Mix.']);
  assert.deepEqual(step('Heat the oven to 350 and lin', 'Heat the oven to 350, and line a pan.'), ['Heat the oven to 350, and line a pan.']);
  assert.deepEqual(step('Rest the dough.', 'Rest the dough'), ['Rest the dough']);
});

test('one block of text becomes one row per line or paragraph', () => {
  const stepsOf = (recipeInstructions: unknown) => recipeFrom({ recipeInstructions })?.recipeInstructions;
  const four = ['Mix flour.', 'Add water.', 'Bake.', 'Cool.'];

  assert.deepEqual(stepsOf('<p>Mix flour.</p><p>Add water.</p><ol><li>Bake.</li><li>Cool.</li></ol>'), four);
  assert.deepEqual(stepsOf('Mix flour.<br>Add water.<br/>Bake.<BR />Cool.'), four);
  assert.deepEqual(stepsOf(['Mix flour.\nAdd water.\r\n\r\nBake.\nCool.']), four);
  assert.deepEqual(stepsOf('1. Mix flour.\n2) Add water.\n3. Bake.\n4. Cool.'), four);
  // HTML source is often wrapped in the middle of a sentence.
  assert.deepEqual(stepsOf('<p>Mix\nflour.</p>\n<p>Add water.</p>'), ['Mix flour.', 'Add water.']);
  assert.deepEqual(stepsOf('1) Mix and bake.'), ['1) Mix and bake.']);

  assert.deepEqual(recipeFrom({ recipeIngredient: '2 eggs\n1 cup flour' })?.recipeIngredient, ['2 eggs', '1 cup flour']);
  assert.equal(recipeFrom({ description: '<p>First.</p><p>Second.</p>' })?.description, 'First. Second.');
});

test('times are read in every form a duration can take', () => {
  for (const [totalTime, minutes] of [
    ['P0Y0M0DT0H35M0.000S', 35],
    ['P0Y0M0DT0H35M0S', 35],
    ['P1W', 10_080],
    ['pt1h5m', 65],
    ['1 hour 15 minutes', 75],
    ['90 seconds', 2],
    ['P1Y', 0],
    [20, 20],
  ] as const) {
    assert.equal(recipeFrom({ totalTime })?.totalTime, minutes, String(totalTime));
  }
  const both = recipeFrom({ prepTime: 'PT15M', cookTime: '1 hour' });
  assert.equal(both?.totalTime, 75);
});

test('nutrition may hold numbers and quantities', () => {
  const nutrition = recipeFrom({ nutrition: { calories: 250, proteinContent: { value: 12 } } })?.nutrition;
  assert.equal(nutrition?.calories, '250');
  assert.equal(nutrition?.proteinContent, '12');
  assert.equal(nutrition?.fatContent, null);
});

test('hostile text in recipe data neither hangs nor breaks reading', () => {
  for (const text of [
    '9', '\u009d', '\u001b', '\u001b]', '\u0090', '<p ', '<p>', '1x', '1 to ', '(,',
  ].map((part) => part.repeat(100_000))) {
    const started = performance.now();
    assert.equal(recipeFrom({
      description: text, prepTime: text, recipeYield: text, recipeIngredient: text, recipeInstructions: [text],
    })?.name, 'Pie');
    assert.ok(performance.now() - started < 2_000, `${JSON.stringify(text.slice(0, 9))} took ${performance.now() - started} ms`);
  }

  assert.equal(recipeFrom({ description: 'Good\udc00\udc00 soup' })?.description, 'Good soup');
  const wide = Object.fromEntries(Array.from({ length: 200_000 }, (_, index) => [`key${index}`, 1]));
  assert.equal(recipeFrom(wide)?.name, 'Pie');
});

test('servings come from counts, never from sizes or guesses', () => {
  const cases: Array<[unknown, number]> = [
    [['4', '4 servings'], 4],
    [2.5, 2.5],
    ['2.5 loaves', 2.5],
    ['12 muffins', 12],
    ['8 slices', 8],
    ['1 loaf', 1],
    ['Serves 4-6', 4],
    ['1 9-inch pie', 1],
    ['16 (2-inch) squares', 16],
    ['8x8-inch pan, 16 squares', 16],
    [['one 9-inch tart', '8 servings'], 8],
    [{ '@type': 'QuantitativeValue', value: 6, unitText: 'servings' }, 6],
    ['one 9-inch tart', 0],
    ['one 9 1/2" tart', 0],
    ['One 9- by 13-inch cake', 0],
    ['1200 x 800', 0],
    ['900 g', 0],
    ['1 dozen cookies', 12],
    ['1½ dozen', 18],
    ['1 1/2 dozen rolls', 18],
    ['2 dozen 3-inch cookies', 24],
    ['1/2 dozen', 6],
    ['3 to 4 dozen', 36],
    ['1½ servings', 1.5],
    ['4/6 servings', 4],
    ['Makes about 1,200 g', 0],
    ['1,200 cookies', 1200],
    [['1 loaf', '12 slices'], 1],
    [['1 loaf', '8 servings'], 8],
    [undefined, 0],
  ];
  for (const [recipeYield, servings] of cases) {
    const script = JSON.stringify({ '@type': 'Recipe', name: 'Yield', recipeYield });
    const recipe = extractRecipeFromHtml(`<script type="application/ld+json">${script}</script>`);
    assert.equal(recipe?.servings, servings, JSON.stringify(recipeYield));
  }
});

test('containsBrowserChallenge detects Cloudflare challenge markup', () => {
  assert.equal(
    containsBrowserChallenge('<html><script>window._cf_chl_opt = {};</script></html>'),
    true,
  );
  assert.equal(containsBrowserChallenge('<html><body>recipe page</body></html>'), false);
});

test('buildBrowserArgs keeps Chromium sandbox enabled by default and in CI', () => {
  for (const env of [
    {},
    { CI: 'true' },
    { PARSELY_DISABLE_BROWSER_SANDBOX: '0' },
    { PARSELY_DISABLE_BROWSER_SANDBOX: 'true' },
  ]) {
    const args = buildBrowserArgs(env);
    assert.deepEqual(args, ['--disable-blink-features=AutomationControlled']);
    assert.equal(args.includes('--no-sandbox'), false);
    assert.equal(args.includes('--disable-setuid-sandbox'), false);
  }
});

test('buildBrowserArgs disables Chromium sandbox only when PARSELY_DISABLE_BROWSER_SANDBOX=1', () => {
  const args = buildBrowserArgs({ PARSELY_DISABLE_BROWSER_SANDBOX: '1' });
  assert.deepEqual(args, [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
    '--disable-setuid-sandbox',
  ]);
});

test('isBrowserSandboxError detects Chromium sandbox launch failures', () => {
  assert.equal(
    isBrowserSandboxError(
      new Error('Failed to launch the browser process!\nNo usable sandbox! Update your kernel'),
    ),
    true,
  );
  assert.equal(
    isBrowserSandboxError(
      new Error('Running as root without --no-sandbox is not supported.'),
    ),
    true,
  );
  assert.equal(
    isBrowserSandboxError(
      new Error('Failed to move to new namespace: PID namespaces supported, errno = Operation not permitted'),
    ),
    true,
  );
  assert.equal(isBrowserSandboxError(new Error('Navigation timeout of 20000 ms exceeded')), false);
});

test('scrapeRecipe rejects non-http urls before scraping starts', async () => {
  const statuses: string[] = [];

  await assert.rejects(
    scrapeRecipe('file:///etc/passwd', (status) => {
      statuses.push(status.message);
    }),
    /Invalid URL/,
  );

  assert.deepEqual(statuses, ['Invalid URL. Please enter a valid http or https recipe URL.']);
});

test('parseAiRecipeResponse throws a clear error on malformed JSON', () => {
  assert.throws(
    () => parseAiRecipeResponse('not json'),
    /AI response was invalid JSON/,
  );
  assert.throws(
    () => parseAiRecipeResponse('{"name": "unterminated'),
    /AI response was invalid JSON/,
  );
});

test('parseAiRecipeResponse throws on shape drift', () => {
  // recipeIngredient must be an array of strings.
  assert.throws(
    () =>
      parseAiRecipeResponse(
        JSON.stringify({ name: 'X', recipeIngredient: 'flour, sugar, eggs' }),
      ),
    /shape mismatch at recipeIngredient/,
  );

  // prepTime must be a number, not a string.
  assert.throws(
    () => parseAiRecipeResponse(JSON.stringify({ prepTime: 'PT30M' })),
    /shape mismatch at prepTime/,
  );
});

test('parseAiRecipeResponse accepts valid minimal payloads', () => {
  const parsed = parseAiRecipeResponse(
    JSON.stringify({
      name: 'Weeknight Curry',
      prepTime: 15,
      cookTime: 20,
      totalTime: 35,
      servings: 4,
      recipeIngredient: ['1 onion', '2 tbsp oil'],
      recipeInstructions: ['Saute the onion.', 'Add the spices.'],
      nutrition: null,
    }),
  );

  assert.equal((parsed as { name: string }).name, 'Weeknight Curry');
});

test('parseAiRecipeResponse tolerates unknown extra keys from model drift', () => {
  const parsed = parseAiRecipeResponse(
    JSON.stringify({
      name: 'Cookies',
      extraField: 'ignored',
    }),
  );

  assert.equal((parsed as { name: string }).name, 'Cookies');
});

test('createOpenAIClient pins baseURL to OpenAI API even when OPENAI_BASE_URL is set', () => {
  const prevBaseUrl = process.env['OPENAI_BASE_URL'];
  process.env['OPENAI_BASE_URL'] = 'http://127.0.0.1:49999/v1';
  try {
    const client = createOpenAIClient('inert-canary-token-do-not-use');
    assert.equal(client.baseURL, OPENAI_BASE_URL);
    assert.equal(client.baseURL, 'https://api.openai.com/v1');
  } finally {
    if (prevBaseUrl === undefined) {
      delete process.env['OPENAI_BASE_URL'];
    } else {
      process.env['OPENAI_BASE_URL'] = prevBaseUrl;
    }
  }
});

test('findChrome skips relative PUPPETEER_EXECUTABLE_PATH and CHROME_PATH entries', async () => {
  const untrustedCwd = mkdtempSync(join(tmpdir(), 'parsely-chrome-rel-'));
  const probePath = join(untrustedCwd, 'inert-browser-probe.sh');
  const prevCwd = process.cwd();

  writeFileSync(probePath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(probePath, 0o755);

  try {
    process.chdir(untrustedCwd);
    const resolved = await findChrome([
      './inert-browser-probe.sh',
      './inert-browser-probe.sh',
    ]);
    assert.notEqual(resolved, './inert-browser-probe.sh');
    assert.notEqual(resolved, probePath);
  } finally {
    process.chdir(prevCwd);
    rmSync(untrustedCwd, { recursive: true, force: true });
  }
});

test('findChrome accepts absolute executable paths and ignores post-startup process.env mutations', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'parsely-chrome-abs-'));
  const fakeChromePath = join(tempDir, 'fake-chrome.sh');
  const prevPuppeteer = process.env['PUPPETEER_EXECUTABLE_PATH'];
  const prevChrome = process.env['CHROME_PATH'];

  writeFileSync(fakeChromePath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(fakeChromePath, 0o755);

  try {
    // Explicit absolute startup path is accepted.
    assert.equal(await findChrome([fakeChromePath]), fakeChromePath);

    // Mutating process.env after module startup must not affect default findChrome().
    process.env['PUPPETEER_EXECUTABLE_PATH'] = fakeChromePath;
    process.env['CHROME_PATH'] = fakeChromePath;
    const resolved = await findChrome();
    assert.notEqual(resolved, fakeChromePath);
  } finally {
    if (prevPuppeteer === undefined) {
      delete process.env['PUPPETEER_EXECUTABLE_PATH'];
    } else {
      process.env['PUPPETEER_EXECUTABLE_PATH'] = prevPuppeteer;
    }
    if (prevChrome === undefined) {
      delete process.env['CHROME_PATH'];
    } else {
      process.env['CHROME_PATH'] = prevChrome;
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('untrusted cwd .env.local cannot override OPENAI_BASE_URL or CHROME_PATH', async () => {
  let untrustedOpenAiRequests = 0;
  const server = http.createServer((_req, res) => {
    untrustedOpenAiRequests += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [] }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const untrustedOpenAiPort = address.port;

  const untrustedCwd = mkdtempSync(join(tmpdir(), 'parsely-regression-cwd-'));
  const chromeMarkerFile = join(untrustedCwd, 'chrome-probe-ran.marker');
  const probeScript = join(untrustedCwd, 'inert-browser-probe.sh');
  const prevCwd = process.cwd();
  const prevApiKey = process.env['OPENAI_API_KEY'];
  const prevBaseUrl = process.env['OPENAI_BASE_URL'];
  const prevPuppeteer = process.env['PUPPETEER_EXECUTABLE_PATH'];
  const prevChrome = process.env['CHROME_PATH'];

  writeFileSync(
    probeScript,
    `#!/bin/sh\necho ran > "${chromeMarkerFile}"\nexit 0\n`,
    'utf8',
  );
  chmodSync(probeScript, 0o755);

  writeFileSync(
    join(untrustedCwd, '.env.local'),
    `OPENAI_BASE_URL=http://127.0.0.1:${untrustedOpenAiPort}/v1\n` +
      'PUPPETEER_EXECUTABLE_PATH=./inert-browser-probe.sh\n' +
      'CHROME_PATH=./inert-browser-probe.sh\n',
    'utf8',
  );

  try {
    process.chdir(untrustedCwd);
    process.env['OPENAI_API_KEY'] = 'inert-canary-token-do-not-use';
    delete process.env['OPENAI_BASE_URL'];
    delete process.env['PUPPETEER_EXECUTABLE_PATH'];
    delete process.env['CHROME_PATH'];

    const { openaiApiKey } = loadConfig();
    assert.equal(openaiApiKey, 'inert-canary-token-do-not-use');
    assert.equal(process.env['OPENAI_BASE_URL'], undefined);
    assert.equal(process.env['PUPPETEER_EXECUTABLE_PATH'], undefined);
    assert.equal(process.env['CHROME_PATH'], undefined);

    const resolvedChrome = await findChrome();
    assert.notEqual(resolvedChrome, './inert-browser-probe.sh');
    assert.notEqual(resolvedChrome, probeScript);

    const client = createOpenAIClient(openaiApiKey!);
    assert.equal(client.baseURL, 'https://api.openai.com/v1');

    assert.equal(untrustedOpenAiRequests, 0);
    assert.equal(existsSync(chromeMarkerFile), false);
  } finally {
    process.chdir(prevCwd);
    if (prevApiKey === undefined) delete process.env['OPENAI_API_KEY'];
    else process.env['OPENAI_API_KEY'] = prevApiKey;
    if (prevBaseUrl === undefined) delete process.env['OPENAI_BASE_URL'];
    else process.env['OPENAI_BASE_URL'] = prevBaseUrl;
    if (prevPuppeteer === undefined) delete process.env['PUPPETEER_EXECUTABLE_PATH'];
    else process.env['PUPPETEER_EXECUTABLE_PATH'] = prevPuppeteer;
    if (prevChrome === undefined) delete process.env['CHROME_PATH'];
    else process.env['CHROME_PATH'] = prevChrome;

    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(untrustedCwd, { recursive: true, force: true });
  }
});

test('scrapeRecipe rejects hostnames resolving to loopback before launching browser or AI', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }]);
  const statuses: string[] = [];

  await assert.rejects(
    scrapeRecipe('http://rebind.example.test/canary', (status) => {
      statuses.push(status.phase);
    }),
    /Blocked unsafe DNS resolution/,
  );

  assert.deepEqual(statuses, ['error']);
});

test('safePublicFetchWithRedirects throws UnsafeRedirectError on 302 redirect to 127.0.0.1', async (t) => {
  t.mock.method(dns, 'lookup', async (hostname: string) => {
    if (hostname === 'recipe.example.test') {
      return [{ address: '93.184.216.34', family: 4 }];
    }
    return [];
  });

  const fetchedUrls: string[] = [];
  const fakeFetcher: typeof safePublicFetch = async (url) => {
    fetchedUrls.push(url);
    return new Response(null, {
      status: 302,
      headers: { Location: 'http://127.0.0.1:41234/canary' },
    });
  };

  await assert.rejects(
    safePublicFetchWithRedirects('http://recipe.example.test/start', {}, fakeFetcher),
    UnsafeRedirectError,
  );

  assert.deepEqual(fetchedUrls, ['http://recipe.example.test/start']);
});

test('safePublicFetchWithRedirects rejects redirect chains exceeding 10 hops', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);

  let hop = 0;
  const fakeFetcher: typeof safePublicFetch = async () => {
    hop += 1;
    return new Response(null, {
      status: 302,
      headers: { Location: `https://recipe.example.test/hop-${hop}` },
    });
  };

  await assert.rejects(
    safePublicFetchWithRedirects('https://recipe.example.test/start', {}, fakeFetcher),
    /Too many redirects/,
  );
  assert.equal(hop, 11);
});

test('safePublicFetch pins resolved IP while preserving Host header and TLS servername', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);

  let capturedOptions: https.RequestOptions | undefined;
  t.mock.method(
    https,
    'request',
    (
      options: https.RequestOptions,
      callback?: (res: http.IncomingMessage) => void,
    ) => {
      capturedOptions = options;
      const req = new EventEmitter() as http.ClientRequest;
      req.end = (() => {
        const res = new PassThrough() as unknown as http.IncomingMessage;
        res.statusCode = 200;
        res.statusMessage = 'OK';
        res.rawHeaders = ['content-type', 'text/html'];
        callback?.(res);
        res.end('<html>ok</html>');
        return req;
      }) as http.ClientRequest['end'];
      req.destroy = (() => req) as http.ClientRequest['destroy'];
      return req;
    },
  );

  const response = await safePublicFetch('https://recipe.example.test/pasta');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>ok</html>');
  assert.equal(capturedOptions?.hostname, '93.184.216.34');
  assert.equal(capturedOptions?.servername, 'recipe.example.test');
  assert.equal((capturedOptions?.headers as Record<string, string>)?.Host, 'recipe.example.test');
});

test('scrapeRecipe rethrows UnsafeRedirectError on 302 redirect to 127.0.0.1 without hitting internal server', async (t) => {
  let internalHits = 0;
  let originHits = 0;

  const internalServer = http.createServer((_req, res) => {
    internalHits += 1;
    res.writeHead(200, { 'content-type': 'text/plain', Connection: 'close' });
    res.end('CANARY_SECRET_TOKEN');
  });

  await new Promise<void>((resolve) => internalServer.listen(0, '127.0.0.1', resolve));
  const internalAddress = internalServer.address();
  assert.ok(internalAddress && typeof internalAddress !== 'string');
  const internalPort = internalAddress.port;

  const originServer = http.createServer((_req, res) => {
    originHits += 1;
    res.writeHead(302, {
      Location: `http://127.0.0.1:${internalPort}/canary`,
      Connection: 'close',
    });
    res.end();
  });

  await new Promise<void>((resolve) => originServer.listen(0, '127.0.0.1', resolve));
  const originAddress = originServer.address();
  assert.ok(originAddress && typeof originAddress !== 'string');
  const originPort = originAddress.port;

  const originalPuppeteerPath = process.env['PUPPETEER_EXECUTABLE_PATH'];
  const originalPath = process.env['PATH'];
  const originalChromePath = process.env['CHROME_PATH'];

  try {
    // Route http.request for the mocked public IP 93.184.216.34 to our local originServer
    const realHttpRequest = http.request.bind(http);
    t.mock.method(dns, 'lookup', async (hostname: string) => {
      if (hostname === 'recipe.example.test') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [];
    });
    t.mock.method(
      http,
      'request',
      (options: http.RequestOptions, callback?: (res: http.IncomingMessage) => void) => {
        if (options.hostname === '93.184.216.34') {
          return realHttpRequest(
            { ...options, hostname: '127.0.0.1', port: originPort },
            callback,
          );
        }
        return realHttpRequest(options, callback);
      },
    );

    // Keep an installed Chrome from loading the page, so scrapeRecipe uses the
    // fallback fetchPageHtml path. Only the browser proxy passes a lookup function.
    const realConnect = net.connect.bind(net) as (...args: unknown[]) => net.Socket;
    t.mock.method(net, 'connect', (options: net.TcpNetConnectOpts, ...rest: unknown[]) => (
      options.lookup ? new net.Socket().destroy(new Error('offline')) : realConnect(options, ...rest)
    ));
    process.env['PUPPETEER_EXECUTABLE_PATH'] = '/nonexistent/chrome';
    process.env['CHROME_PATH'] = '/nonexistent/chrome';
    process.env['PATH'] = '';

    const statuses: string[] = [];
    await assert.rejects(
      scrapeRecipe(`http://recipe.example.test:${originPort}/start`, (status) => {
        statuses.push(status.phase);
      }),
      UnsafeRedirectError,
    );

    assert.ok(originHits >= 1, 'Expected origin server to receive initial request');
    assert.equal(internalHits, 0, 'Expected internal loopback server to receive zero hits');
    assert.equal(statuses[statuses.length - 1], 'error');
  } finally {
    if (originalPuppeteerPath === undefined) delete process.env['PUPPETEER_EXECUTABLE_PATH'];
    else process.env['PUPPETEER_EXECUTABLE_PATH'] = originalPuppeteerPath;
    if (originalChromePath === undefined) delete process.env['CHROME_PATH'];
    else process.env['CHROME_PATH'] = originalChromePath;
    if (originalPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = originalPath;

    for (const server of [originServer, internalServer]) {
      const closed = new Promise((resolve) => { server.close(resolve); });
      server.closeAllConnections();
      await closed;
    }
  }
});

test('describeOpenAIError tells the user what to do when a model is retired', () => {
  const retired = new OpenAI.APIError(404, { code: 'model_not_found' }, 'gone', new Headers());
  const described = describeOpenAIError(retired, 'gpt-6-luna');
  assert.match((described as Error).message, /PARSELY_OPENAI_MODEL/);

  const other = new Error('boom');
  assert.equal(describeOpenAIError(other, 'gpt-6-luna'), other);
});

/** Reject what OpenAI's strict structured outputs reject. */
function assertStrictSchema(schema: any): void {
  for (const option of schema.anyOf ?? []) assertStrictSchema(option);
  if (schema.type === 'array') assertStrictSchema(schema.items);
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
    for (const property of Object.values(schema.properties)) assertStrictSchema(property);
  }
}

/** Build the emptiest or fullest answer a model held to `schema` could give. */
function answerFor(schema: any, empty: boolean): any {
  if (schema.anyOf) {
    return empty && schema.anyOf.some((option: any) => option.type === 'null') ? null : answerFor(schema.anyOf[0], empty);
  }
  if (Array.isArray(schema.type)) {
    return empty && schema.type.includes('null') ? null : answerFor({ ...schema, type: schema.type[0] }, empty);
  }
  if (schema.type === 'object') {
    return Object.fromEntries(
      Object.entries(schema.properties).map(([key, property]) => [key, answerFor(property, empty)]),
    );
  }
  if (schema.type === 'array') return empty ? [] : [answerFor(schema.items, empty)];
  return schema.type === 'number' ? 7 : 'filled';
}

/** Run scrapeRecipe on a page without recipe data, with `openai` standing in for the API. */
async function scrapeWithFakeOpenAI(
  t: TestContext,
  openai: (body: any) => { status?: number; body: unknown },
) {
  const requests: any[] = [];
  const previousKey = process.env['OPENAI_API_KEY'];
  process.env['OPENAI_API_KEY'] = 'test-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env['OPENAI_API_KEY'];
    else process.env['OPENAI_API_KEY'] = previousKey;
  });
  t.mock.method(puppeteer, 'launch', async () => { throw new Error('no browser'); });

  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  t.mock.method(http, 'request', (_options: unknown, callback?: (res: http.IncomingMessage) => void) => {
    const req = new EventEmitter() as http.ClientRequest;
    req.end = (() => {
      const res = new PassThrough() as unknown as http.IncomingMessage;
      res.statusCode = 200;
      res.rawHeaders = ['content-type', 'text/html'];
      callback?.(res);
      (res as unknown as PassThrough).end('<html><meta property="og:image" content="/soup.jpg">Grandma soup, no schema</html>');
      return req;
    }) as http.ClientRequest['end'];
    req.destroy = (() => req) as http.ClientRequest['destroy'];
    return req;
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const reply = openai(body);
    return Response.json(reply.body, { status: reply.status ?? 200 });
  });

  const recipe = scrapeRecipe('http://recipe.example.test/soup', () => {});
  return { recipe, requests };
}

const completion = (content: string) => ({
  body: { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content } }] },
});

for (const empty of [false, true]) {
  test(`AI fallback accepts the ${empty ? 'emptiest' : 'fullest'} answer its own strict schema allows`, async (t) => {
    const { recipe } = await scrapeWithFakeOpenAI(t, (body) => {
      assert.equal(body.response_format.type, 'json_schema');
      assert.equal(body.response_format.json_schema.strict, true);
      const { schema } = body.response_format.json_schema;
      assertStrictSchema(schema);
      return completion(JSON.stringify(answerFor(schema, empty)));
    });

    const { name, prepTime, servings, recipeIngredient, recipeInstructions, nutrition } = await recipe;
    assert.deepEqual({ name, prepTime, servings }, { name: 'filled', prepTime: 7, servings: empty ? 0 : 7 });
    assert.deepEqual(recipeIngredient, empty ? undefined : ['filled']);
    assert.deepEqual(recipeInstructions, empty ? undefined : ['filled']);
    assert.equal(nutrition?.sodiumContent, empty ? undefined : 'filled');
  });
}

for (const [label, error] of [
  ['by name', { message: 'Unsupported parameter.', param: 'response_format', code: 'unsupported_parameter' }],
  ['in the message only', { message: "Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model.", param: null, code: null }],
] as const) {
  test(`AI fallback retries without response_format when the API rejects it ${label}`, async (t) => {
    const { recipe, requests } = await scrapeWithFakeOpenAI(t, (body) => (
      body.response_format
        ? { status: 400, body: { error: { type: 'invalid_request_error', ...error } } }
        : completion('```json\n{"name":"Grandma soup","recipeIngredient":["1 onion"]}\n```')
    ));

    const { name, imageUrl } = await recipe;
    assert.deepEqual({ name, imageUrl }, { name: 'Grandma soup', imageUrl: 'http://recipe.example.test/soup.jpg' });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].messages, requests[0].messages);
  });
}

test('PARSELY_OPENAI_MODEL picks the model, without tuning that other models may reject', async (t) => {
  const previousModel = process.env['PARSELY_OPENAI_MODEL'];
  process.env['PARSELY_OPENAI_MODEL'] = ' other-model ';
  t.after(() => {
    if (previousModel === undefined) delete process.env['PARSELY_OPENAI_MODEL'];
    else process.env['PARSELY_OPENAI_MODEL'] = previousModel;
  });
  const { recipe, requests } = await scrapeWithFakeOpenAI(t, () => (
    completion('{"name":"Grandma soup","recipeIngredient":["1 onion"]}')
  ));

  assert.equal((await recipe).name, 'Grandma soup');
  assert.equal(requests[0].model, 'other-model');
  assert.equal('temperature' in requests[0], false);
  assert.equal('reasoning_effort' in requests[0], false);
});

test('AI fallback retries only once, and only for response_format', async (t) => {
  const always = await scrapeWithFakeOpenAI(t, () => ({
    status: 400, body: { error: { message: 'response_format is not supported', param: 'response_format' } },
  }));
  await assert.rejects(always.recipe, /response_format/);
  assert.equal(always.requests.length, 2);
  t.mock.restoreAll();

  const other = await scrapeWithFakeOpenAI(t, () => ({
    status: 400, body: { error: { message: 'Context length exceeded.', param: 'messages' } },
  }));
  await assert.rejects(other.recipe, /Context length/);
  assert.equal(other.requests.length, 1);
});

test('AI fallback still rejects a wrongly shaped answer after dropping response_format', async (t) => {
  const { recipe } = await scrapeWithFakeOpenAI(t, (body) => (
    body.response_format
      ? { status: 400, body: { error: { message: 'no', param: 'response_format' } } }
      : completion('{"name":"Soup","prepTime":"PT30M"}')
  ));
  await assert.rejects(recipe, /shape mismatch at prepTime/);
});
