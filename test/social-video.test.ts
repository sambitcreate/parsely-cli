import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectSocialVideoPlatform,
  extractSocialMetadataFromHtml,
  formatSocialVideoFallbackMessage,
  isSocialVideoUrl,
  parseYouTubeVideoUrl,
} from '../src/utils/social-video.js';

describe('social-video URL classification (CLI)', () => {
  it('recognizes all 6 social and video platforms', () => {
    const cases: Array<[string, string]> = [
      ['https://www.youtube.com/watch?v=6JdUYy_LRQ8', 'youtube'],
      ['https://youtu.be/sVWSa558KGE', 'youtube'],
      ['https://www.youtube.com/shorts/6JdUYy_LRQ8', 'youtube'],
      ['https://www.tiktok.com/@chef/video/7345678901234567890', 'tiktok'],
      ['https://vm.tiktok.com/ZM6abc123/', 'tiktok'],
      ['https://www.instagram.com/reel/C1234567890/', 'instagram'],
      ['https://www.facebook.com/reel/1234567890', 'facebook'],
      ['https://fb.watch/abc123XYZ/', 'facebook'],
      ['https://www.pinterest.com/pin/1234567890/', 'pinterest'],
      ['https://pin.it/3abcXYZ', 'pinterest'],
      ['https://www.reddit.com/r/GifRecipes/comments/abc123/pasta/', 'reddit'],
      ['https://v.redd.it/xyz987', 'reddit'],
    ];

    for (const [url, expected] of cases) {
      assert.equal(detectSocialVideoPlatform(url), expected);
      assert.equal(isSocialVideoUrl(url), true);
    }

    assert.equal(detectSocialVideoPlatform('https://www.seriouseats.com/pasta'), null);
    assert.equal(isSocialVideoUrl('https://www.seriouseats.com/pasta'), false);
  });

  it('canonicalizes YouTube watch and Shorts links', () => {
    assert.deepEqual(parseYouTubeVideoUrl('https://www.youtube.com/shorts/sVWSa558KGE'), {
      videoId: 'sVWSa558KGE',
      canonicalUrl: 'https://www.youtube.com/watch?v=sVWSa558KGE',
      isShort: true,
    });
    assert.deepEqual(parseYouTubeVideoUrl('https://youtu.be/6JdUYy_LRQ8'), {
      videoId: '6JdUYy_LRQ8',
      canonicalUrl: 'https://www.youtube.com/watch?v=6JdUYy_LRQ8',
      isShort: false,
    });
    assert.equal(parseYouTubeVideoUrl('https://www.youtube.com/watch?v=bad'), null);
  });

  it('extracts OpenGraph captions and VideoObject metadata from social HTML', () => {
    const html = `
      <html><head>
        <meta property="og:title" content="Crispy Garlic Noodles" />
        <meta property="og:description" content="200g noodles, 2 tbsp chili oil. Boil and toss." />
        <script type="application/ld+json">
          {"@type":"VideoObject","description":"Full video description with sauce ratios"}
        </script>
      </head><body></body></html>
    `;
    const signals = extractSocialMetadataFromHtml(html);
    assert.match(signals, /Crispy Garlic Noodles/);
    assert.match(signals, /200g noodles, 2 tbsp chili oil/);
    assert.match(signals, /Full video description with sauce ratios/);
  });

  it('returns tailored guidance for YouTube vs non-YouTube social links', () => {
    assert.match(formatSocialVideoFallbackMessage('youtube'), /Gemini/i);
    assert.match(formatSocialVideoFallbackMessage('tiktok'), /screenshots or a short clip/i);
  });
});
