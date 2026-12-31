import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import type http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { containsBrowserChallenge, extractRecipeFromHtml, tidyRecipeText } from '../src/services/page-recipe.js';
import { buildBrowserArgs, findChrome, isBrowserSandboxError, scrapeRecipe } from '../src/services/scraper.js';
import {
  safePublicFetch,
  safePublicFetchWithRedirects,
  UnsafeRedirectError,
} from '../src/utils/ssrf.js';

/** The recipe on a page with these blocks of recipe data. */
const recipeInBlocks = (blocks: string[]) => extractRecipeFromHtml(
  blocks.map((block) => `<script type="application/ld+json">${block}</script>`).join(''),
);

test('extractRecipeFromHtml returns a direct Recipe object', () => {
  const recipe = recipeInBlocks([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Recipe',
      name: 'Simple Soup',
    }),
  ]);

  assert.equal(recipe?.name, 'Simple Soup');
});

test('extractRecipeFromHtml finds a Recipe inside @graph', () => {
  const recipe = recipeInBlocks([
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

test('extractRecipeFromHtml ignores invalid JSON blocks', () => {
  const recipe = recipeInBlocks([
    '{"@type":"Recipe",',
    JSON.stringify({ '@type': 'Recipe', name: 'Valid Recipe' }),
  ]);

  assert.equal(recipe?.name, 'Valid Recipe');
});

test('extractRecipeFromHtml skips non-object JSON-LD nodes', () => {
  const recipe = recipeInBlocks([
    'null',
    JSON.stringify(['breadcrumb', null, { '@type': 'Recipe', name: 'Object Recipe' }]),
  ]);

  assert.equal(recipe?.name, 'Object Recipe');
});

test('extractRecipeFromHtml recognizes schema.org URL recipe types', () => {
  const recipe = recipeInBlocks([
    JSON.stringify({
      '@context': 'https://schema.org',
      '@type': ['https://schema.org/Recipe', 'CreativeWork'],
      name: 'Schema URL Soup',
    }),
  ]);

  assert.equal(recipe?.name, 'Schema URL Soup');
});

test('extractRecipeFromHtml tolerates non-object JSON-LD and nested recipe nodes', () => {
  const recipe = recipeInBlocks([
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

test('extractRecipeFromHtml picks a complete recipe, and the first of several', () => {
  const teaser = { '@type': 'Recipe', name: 'Teaser', url: 'https://example.com/pie', image: 'https://example.com/pie.jpg' };
  const listOnly = { '@type': 'Recipe', name: 'List only', recipeIngredient: ['a', 'b', 'c', 'd', 'e'] };
  const full = {
    '@type': 'Recipe',
    name: 'Full',
    recipeIngredient: ['1 onion', '2 eggs'],
    recipeInstructions: [{ '@type': 'HowToSection', itemListElement: [{ text: 'Chop.' }, { text: 'Fry.' }] }],
  };
  const short = { ...full, recipeInstructions: 'Chop and fry.' };
  const pick = (...blocks: object[]) => recipeInBlocks(blocks.map((block) => JSON.stringify(block)));

  assert.equal(pick({ '@graph': [teaser, listOnly, full] })?.name, 'Full');
  assert.equal(pick(full, { ...full, name: 'Same size' })?.name, 'Full');
  assert.equal(pick(short, { ...full, name: 'Longer' })?.name, 'Full');
  assert.deepEqual(pick(short, full)?.recipeInstructions, ['Chop.', 'Fry.']);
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

test('extractRecipeFromHtml stays fast with many recipe blocks', () => {
  const recipes = [
    { '@type': 'Recipe', name: 'Soup', recipeIngredient: Array.from({ length: 20_000 }, () => 'salt'), recipeInstructions: 'Cook.' },
    ...Array.from({ length: 20_000 }, () => ({ '@type': 'Recipe' })),
  ];
  const started = performance.now();
  assert.equal(recipeInBlocks([JSON.stringify(recipes)])?.name, 'Soup');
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
    [['2', '2 dozen'], 24],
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
    scrapeRecipe('file:///etc/passwd', (message) => statuses.push(message)),
    /Invalid URL/,
  );

  assert.deepEqual(statuses, []);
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

test('scrapeRecipe rejects hostnames resolving to loopback before connecting', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }]);
  const statuses: string[] = [];

  await assert.rejects(
    scrapeRecipe('http://rebind.example.test/canary', (message) => statuses.push(message)),
    /Blocked unsafe DNS resolution/,
  );

  assert.deepEqual(statuses, []);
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

test('safePublicFetch connects to the checked address while preserving Host header and TLS servername', async (t) => {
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
  capturedOptions?.lookup?.('recipe.example.test', { all: true }, (_error, addresses) => {
    assert.deepEqual(addresses, [{ address: '93.184.216.34', family: 4 }]);
  });
  assert.equal(typeof capturedOptions?.lookup, 'function');
  assert.equal(capturedOptions?.servername, 'recipe.example.test');
  assert.equal((capturedOptions?.headers as Record<string, string>)?.Host, 'recipe.example.test');
});

test('extractRecipeFromHtml reads tags, ratings on any scale, and notes, and leaves out what is empty', () => {
  const plain = recipeFrom({});
  assert.deepEqual([plain?.tags, plain?.rating, plain?.reviewCount, plain?.notes], [undefined, undefined, undefined, undefined]);
  for (const [aggregateRating, rating, reviewCount] of [
    [{ ratingValue: 4.6, ratingCount: 19366, reviewCount: 5 }, 4.6, 19366],
    [{ ratingValue: '8.6', bestRating: 10, reviewCount: '1,149' }, 4.3, 1149],
    [{ ratingValue: 80, bestRating: 100, worstRating: 0 }, 4, undefined],
    [{ ratingValue: 4.5, bestRating: 100 }, 4.5, undefined],
    [{ ratingValue: 0, ratingCount: 0 }, undefined, undefined],
    [{ ratingValue: 'great' }, undefined, undefined],
  ] as const) {
    const recipe = recipeFrom({ aggregateRating });
    assert.deepEqual([recipe?.rating, recipe?.reviewCount], [rating, reviewCount], JSON.stringify(aggregateRating));
  }
  assert.deepEqual(recipeFrom({ keywords: ['One pot, easy', ''], recipeCuisine: 'Thai &amp; Lao' })?.tags, ['One pot, easy', 'Thai & Lao']);
  assert.equal(recipeFrom({ recipeNotes: 'Notes:\nServe warm.' })?.notes, 'Serve warm.');
});

test('a step name that only counts is left out in every language, and a second heading too', () => {
  const step = (name: string, text = 'Mix it.') => recipeFrom({ recipeInstructions: [{ '@type': 'HowToStep', name, text }] })?.recipeInstructions?.[0];
  for (const name of [
    'Step 1', '\u00c9tape 1', 'E\u0301tape 2 :', 'B\u01b0\u1edbc 1', '\u0392\u03ae\u03bc\u03b1 1', 'Paso n.\u00ba 1', 'Paso n\u00famero 1', '\u624b\u98061', '1\ub2e8\uacc4',
    'Step1', 'Step 1 of 4', 'Schritt 1/4', 'Step #3', '2.', '3',
  ]) assert.equal(step(name), 'Mix it.', name);
  for (const name of ['Day 1 dough', 'Cool 10 minutes', '\u00c9tuver']) assert.equal(step(name), `${name}: Mix it.`);

  assert.equal(step('Cook Bacon', 'Cook the Bacon: In a large pot, fry it.'), 'Cook the Bacon: In a large pot, fry it.');
  assert.equal(step('Add broth and bake', 'Bake: Add 4 cups.'), 'Bake: Add 4 cups.');
  assert.equal(step('Make the dough', 'Combine the following: flour, salt.'), 'Make the dough: Combine the following: flour, salt.');
  assert.equal(step('Saut\u00e9 onions', 'Saute onions for a minute.'), 'Saute onions for a minute.');
});

test('recipe data in the attributes of the page is read when there is no other', () => {
  const html = `<div itemscope itemtype="http://schema.org/WebPage"><h1 itemprop="name">Best of the week</h1>
    <article itemscope itemtype="https://schema.org/Recipe">
      <h2 itemprop="name">Pea <b>soup</b></h2>
      <div itemprop="author" itemscope itemtype="https://schema.org/Person"><span itemprop="name">Ann</span></div>
      <meta itemprop="recipeYield" content="4 bowls"><time itemprop="cookTime" datetime="PT20M">20 minutes</time>
      <img itemprop="image" src="/soup.jpg"><span itemprop="recipeCategory">Soups</span>
      <div itemprop="aggregateRating" itemscope><span itemprop="ratingValue">4.5</span></div>
      <ul><li itemprop="recipeIngredient">500 g peas</li><li itemprop="recipeIngredient">1 onion</li></ul>
      <div itemprop="recipeInstructions"><ol><li>Chop.</li><li>Boil.</li></ol></div>
    </article></div>`;
  const recipe = extractRecipeFromHtml(html, 'https://example.com/soup');
  assert.deepEqual(
    [recipe?.name, recipe?.yieldText, recipe?.servings, recipe?.cookTime, recipe?.imageUrl, recipe?.tags, recipe?.rating],
    ['Pea soup', '4 bowls', 4, 20, 'https://example.com/soup.jpg', ['Soups'], 4.5],
  );
  assert.deepEqual(recipe?.recipeIngredient, ['500 g peas', '1 onion']);
  assert.deepEqual(recipe?.recipeInstructions, ['Chop.', 'Boil.']);

  const steps = extractRecipeFromHtml(`<div itemscope itemtype="https://schema.org/Recipe"><b itemprop="name">Tea</b>
    <div itemprop="recipeInstructions" itemscope itemtype="https://schema.org/HowToStep"><p itemprop="text">Boil water.</p></div>
    <div itemprop="recipeInstructions" itemscope itemtype="https://schema.org/HowToStep"><p itemprop="text">Pour.</p></div></div>`);
  assert.deepEqual(steps?.recipeInstructions, ['Boil water.', 'Pour.']);

  // Recipe data in a script is more complete, so it wins.
  const both = `<script type="application/ld+json">{"@type":"Recipe","name":"From data"}</script>${html}`;
  assert.equal(extractRecipeFromHtml(both)?.name, 'From data');
});

test('servings are the number of people, not the number of loaves before it', () => {
  for (const [recipeYield, servings] of [
    ['1 loaf, 10 serving(s)', 10], ['2 loaves (serves 12)', 12], ['1 pie (8 portions)', 8], ['3 cups, for 6 people', 6],
    ['4 servings, 2 cups each', 4], ['2 to 3 servings', 2], ['1 loaf (16 pieces)', 1], ['10 - 12 serving(s)', 10],
    ['1 1/2 servings', 1.5], ['Serves 4 to 6', 4], ['2 dozen servings', 24],
  ] as const) assert.equal(recipeFrom({ recipeYield })?.servings, servings, recipeYield);
});
