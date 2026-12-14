import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  containsBrowserChallenge,
  extractRecipeFromHtml,
  findRecipeJson,
  normalizeAiRecipe,
  parseAiRecipeResponse,
  scrapeRecipe,
} from '../src/services/scraper.js';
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
    { itemListElement: [{ text: 'Fold in cilantro.' }] },
  ]);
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

test('extractRecipeFromHtml returns null when no recipe schema exists', () => {
  assert.equal(extractRecipeFromHtml('<html><body><h1>Hello</h1></body></html>'), null);
});

test('normalizeAiRecipe keeps only supported recipe fields', () => {
  const recipe = normalizeAiRecipe({
    name: ' Weeknight Curry ',
    prepTime: 'PT15M',
    recipeIngredient: [' 1 onion ', '<b>2 tbsp oil</b>'],
    recipeInstructions: {
      itemListElement: [
        { text: ' Saute the onion. ' },
        { text: '<em>Add</em> the spices.' },
      ],
    },
    source: 'browser',
    arbitrary: 'ignored',
  });

  assert.deepEqual(recipe, {
    name: 'Weeknight Curry',
    description: undefined,
    prepTime: 15,
    cookTime: 0,
    totalTime: 15,
    servings: 4,
    recipeIngredient: ['1 onion', '2 tbsp oil'],
    recipeInstructions: [{ itemListElement: [{ text: 'Saute the onion.' }, { text: 'Add the spices.' }] }],
    nutrition: null,
    source: 'ai',
  });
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

test('containsBrowserChallenge detects Cloudflare challenge markup', () => {
  assert.equal(
    containsBrowserChallenge('<html><script>window._cf_chl_opt = {};</script></html>'),
    true,
  );
  assert.equal(containsBrowserChallenge('<html><body>recipe page</body></html>'), false);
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

    // Disable Chrome lookup so scrapeRecipe exercises the fallback fetchAiSource path directly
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

    await new Promise<void>((resolve) => originServer.close(() => resolve()));
    await new Promise<void>((resolve) => internalServer.close(() => resolve()));
  }
});
