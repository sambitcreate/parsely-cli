import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPageText } from '../src/services/page-text.js';

test('extractPageText separates blocks and keeps inline text together', () => {
  const text = extractPageText(`
    <html><head>
      <title>Toast | Blog</title>
      <meta property="og:title" content="Best Toast">
      <meta property="og:description" content="Caption: 2 slices bread, butter.">
      <style>.x{color:red}</style>
    </head><body>
      <nav><a href="/">Home</a></nav>
      <h2>Ingredients</h2><ul><li>2 slices <b>rye</b>&nbsp;bread</li><li><span>1</span> tbsp butter</li></ul>
      <p>Toast the bread.<br>Spread<em>able</em> butter.</p><table><tr><td>Salt</td><td>1 pinch</td></tr></table>
      <script>track('ads')</script>
    </body></html>`, 10_000);

  assert.equal(text, [
    'Toast | Blog', 'Best Toast', 'Caption: 2 slices bread, butter.', '',
    'Ingredients', '2 slices rye bread', '1 tbsp butter', 'Toast the bread.', 'Spreadable butter.', 'Salt', '1 pinch',
  ].join('\n'));
});

test('extractPageText keeps the recipe card and recipe data of a page over the limit', () => {
  const story = '<p>A long story about autumn leaves.</p>'.repeat(5_000);
  const teaser = '<div class="recipe-card"><a href="/pie">Apple pie</a></div>';
  const text = extractPageText(`
    <script type="application/ld+json">{"@type":"BreadcrumbList","name":"Home > Recipes"}</script>
    <script type="application/ld+json">{"@type":["Recipe"],"name":"Broken "JSON" cookies"}</script>
    <article itemscope itemtype="https://schema.org/Recipe">
      ${teaser.repeat(50)}${story}
      <div class="wprm-recipe-container"><ul><li>1 cup butter</li><li>2 cups flour</li></ul><ol><li>Cream the butter.</li></ol></div>
    </article>`, 120_000);

  assert.equal(text.length, 120_000);
  assert.match(text, /^\{"@type":\["Recipe"\],"name":"Broken "JSON" cookies"\}\n\n1 cup butter\n2 cups flour\nCream the butter\.\n\n/);
  assert.doesNotMatch(text, /BreadcrumbList/);
});

test('extractPageText falls back to script data and survives deep nesting', () => {
  const state = '{"props":{"ingredients":["1 onion"]}}';
  assert.match(
    extractPageText(`<div id="root"></div><script id="__NEXT_DATA__" type="application/json">${state}</script>`, 1_000),
    /1 onion/,
  );
  assert.equal(extractPageText(`${'<div>'.repeat(20_000)}soup`, 1_000), 'soup');
});

test('extractPageText reads cards inside cards once', () => {
  const nested = 6_000;
  const html = `${'<div class="recipe-card">'.repeat(nested)}${'<p>1 cup flour</p>'.repeat(10_000)}${'</div>'.repeat(nested)}`;
  const started = performance.now();
  assert.match(extractPageText(html, 120_000), /^1 cup flour\n1 cup flour\n/);
  assert.ok(performance.now() - started < 5_000);
});
