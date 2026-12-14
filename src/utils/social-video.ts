import * as cheerio from 'cheerio';

export type SocialVideoPlatform =
  | 'youtube'
  | 'tiktok'
  | 'instagram'
  | 'facebook'
  | 'pinterest'
  | 'reddit';

const PLATFORM_LABELS: Record<SocialVideoPlatform, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  facebook: 'Facebook',
  pinterest: 'Pinterest',
  reddit: 'Reddit',
};

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function normalizeHost(urlInput: string): string | null {
  try {
    const parsed = new URL(urlInput);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function detectSocialVideoPlatform(urlInput: string): SocialVideoPlatform | null {
  const host = normalizeHost(urlInput);
  if (!host) return null;

  if (hostMatches(host, 'youtube.com') || hostMatches(host, 'youtu.be') || hostMatches(host, 'youtube-nocookie.com')) {
    return 'youtube';
  }
  if (hostMatches(host, 'tiktok.com')) {
    return 'tiktok';
  }
  if (hostMatches(host, 'instagram.com') || hostMatches(host, 'instagr.am')) {
    return 'instagram';
  }
  if (hostMatches(host, 'facebook.com') || hostMatches(host, 'fb.watch') || hostMatches(host, 'fb.com')) {
    return 'facebook';
  }
  if (hostMatches(host, 'pinterest.com') || hostMatches(host, 'pin.it')) {
    return 'pinterest';
  }
  if (hostMatches(host, 'reddit.com') || hostMatches(host, 'redd.it')) {
    return 'reddit';
  }
  return null;
}

export function isSocialVideoUrl(urlInput: string): boolean {
  return detectSocialVideoPlatform(urlInput) !== null;
}

export interface ParsedYouTubeVideoUrl {
  videoId: string;
  canonicalUrl: string;
  isShort: boolean;
}

export function parseYouTubeVideoUrl(urlInput: string): ParsedYouTubeVideoUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(urlInput);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const segments = parsed.pathname.split('/').filter(Boolean);
  let videoId: string | null = null;
  let isShort = false;

  if (host === 'youtu.be') {
    videoId = segments[0] ?? null;
  } else if (hostMatches(host, 'youtube.com') || hostMatches(host, 'youtube-nocookie.com')) {
    if (segments[0] === 'watch') {
      videoId = parsed.searchParams.get('v');
    } else if (segments[0] === 'shorts' && segments[1]) {
      videoId = segments[1];
      isShort = true;
    } else if ((segments[0] === 'embed' || segments[0] === 'live') && segments[1]) {
      videoId = segments[1];
    }
  }

  if (!videoId || !YOUTUBE_VIDEO_ID_RE.test(videoId)) return null;
  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    isShort,
  };
}

/**
 * Extract structured social caption, OpenGraph metadata, and VideoObject
 * descriptions from HTML so AI extraction focuses on recipe signals rather
 * than social shell markup.
 */
export function extractSocialMetadataFromHtml(html: string): string {
  if (!html.trim()) return '';
  const $ = cheerio.load(html);
  const parts: string[] = [];

  const title =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('meta[name="twitter:title"]').attr('content')?.trim() ||
    $('title').first().text().trim();
  if (title) parts.push(`Title: ${title}`);

  const ogDesc = $('meta[property="og:description"]').attr('content')?.trim();
  const metaDesc = $('meta[name="description"]').attr('content')?.trim();
  if (ogDesc) parts.push(`Caption: ${ogDesc}`);
  if (metaDesc && metaDesc !== ogDesc) parts.push(`Description: ${metaDesc}`);

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const nodes = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const type = String((node as Record<string, unknown>)['@type'] ?? '').toLowerCase();
        if (type.includes('video')) {
          const desc = (node as Record<string, unknown>).description;
          const transcript = (node as Record<string, unknown>).transcript;
          if (typeof desc === 'string' && desc.trim()) {
            parts.push(`Video description: ${desc.trim()}`);
          }
          if (typeof transcript === 'string' && transcript.trim()) {
            parts.push(`Video transcript: ${transcript.trim()}`);
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });

  return parts.join('\n\n').trim();
}

export function formatSocialVideoFallbackMessage(platform: SocialVideoPlatform): string {
  const label = PLATFORM_LABELS[platform];
  if (platform === 'youtube') {
    return (
      `This ${label} video did not include written ingredients and steps in its page metadata. ` +
      'Paste this link at https://parsely.us to analyze the video audio and frames with Gemini.'
    );
  }
  return (
    `This ${label} post does not include written ingredients and steps in its public caption. ` +
    'Open https://parsely.us or the Parsely mobile app to attach screenshots or a short clip for private extraction.'
  );
}
