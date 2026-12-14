import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractRecipeFromHtml,
  normalizeVideo,
  sanitizeVideoUrl,
} from '../src/services/scraper.js';

test('sanitizeVideoUrl enforces HTTPS and rejects credentials or sensitive params', () => {
  assert.equal(sanitizeVideoUrl('http://cdn.example.com/demo.mp4'), null);
  assert.equal(sanitizeVideoUrl('https://user:pass@cdn.example.com/demo.mp4'), null);
  assert.equal(sanitizeVideoUrl('https://cdn.example.com/demo.mp4?token=abc'), null);
  assert.equal(
    sanitizeVideoUrl('https://cdn.example.com/demo.mp4'),
    'https://cdn.example.com/demo.mp4',
  );
});

test('extractRecipeFromHtml extracts sanitized video, instruction sections, yieldUnit, and nutrition.servingSize', () => {
  const html = `
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Recipe",
            "name": "Banana Muffins",
            "recipeYield": "12 muffins",
            "recipeIngredient": ["3 bananas", "2 cups flour"],
            "recipeInstructions": [
              {
                "@type": "HowToSection",
                "name": "Batter",
                "itemListElement": [
                  { "@type": "HowToStep", "text": "Mash bananas and mix with flour." }
                ]
              },
              {
                "@type": "HowToSection",
                "name": "Bake",
                "itemListElement": [
                  { "@type": "HowToStep", "text": "Bake at 350F for 20 minutes." }
                ]
              }
            ],
            "nutrition": {
              "@type": "NutritionInformation",
              "calories": "210 calories",
              "servingSize": "1 muffin"
            },
            "video": {
              "@type": "VideoObject",
              "name": "Muffin Walkthrough",
              "contentUrl": "https://cdn.example.com/muffins.mp4",
              "embedUrl": "http://insecure.example.com/embed",
              "thumbnailUrl": "https://user:secret@cdn.example.com/thumb.jpg"
            }
          }
        </script>
      </head>
    </html>
  `;

  const recipe = extractRecipeFromHtml(html);
  assert.ok(recipe);
  assert.equal(recipe.servings, 12);
  assert.equal(recipe.yieldText, '12 muffins');
  assert.equal(recipe.yieldQuantity, 12);
  assert.equal(recipe.yieldUnit, 'muffins');
  assert.deepEqual(recipe.instructionSections, ['Batter', 'Bake']);
  assert.equal(recipe.nutrition?.servingSize, '1 muffin');
  assert.deepEqual(recipe.video, {
    name: 'Muffin Walkthrough',
    description: null,
    url: null,
    contentUrl: 'https://cdn.example.com/muffins.mp4',
    embedUrl: null,
    thumbnailUrl: null,
    duration: null,
    uploadDate: null,
  });
});

test('normalizeVideo returns null when all candidate URLs are unsafe', () => {
  assert.equal(
    normalizeVideo({
      contentUrl: 'http://example.com/video.mp4',
      embedUrl: 'https://user:pass@youtube.com/embed/123',
    }),
    null,
  );
});
