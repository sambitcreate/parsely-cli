import * as cheerio from 'cheerio';

export interface PageNode {
  type: string;
  name?: string;
  data?: string;
  children?: PageNode[];
}

const SKIPPED_ELEMENTS = new Set([
  'footer', 'head', 'iframe', 'nav', 'noscript', 'script', 'style', 'svg', 'template',
]);

/** Every other element starts a new line, so that words do not run together. */
const INLINE_ELEMENTS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'img', 'input',
  'ins', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr',
]);

const RECIPE_CARDS = [
  '[itemtype*="schema.org/Recipe"]',
  '.wprm-recipe-container',
  '.tasty-recipes',
  '.mv-create-card',
  '.easyrecipe',
  '.jetpack-recipe',
  '.recipe-card',
  '[id*="recipe-card"]',
].join(', ');

const JSON_LD_LIMIT = 40_000;

/**
 * Visit a node and everything in it, in page order. `enter` may return a function
 * to call on the way out, or false to skip what is inside.
 */
export function walkPage(root: PageNode, enter: (node: PageNode) => (() => void) | false | void): void {
  // Not recursive, because a page can nest elements deeper than the call stack.
  const pending: Array<PageNode | (() => void)> = [root];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (typeof next === 'function') {
      next();
      continue;
    }
    const leave = enter(next);
    if (leave === false) continue;
    if (leave) pending.push(leave);
    const children = next.children ?? [];
    for (let i = children.length - 1; i >= 0; i -= 1) pending.push(children[i]!);
  }
}

/**
 * Read the visible text of a page and where each card lies in it. One pass does
 * both, because reading every card inside another again would be slow.
 */
function readableText(root: PageNode, isCard: (node: PageNode) => boolean) {
  const cards: Array<{ start: number; end: number }> = [];
  const parts: string[] = [];
  let length = 0;
  /** The space or line break to write before the next word. */
  let gap = '';

  walkPage(root, (node) => {
    if (node.type === 'text') {
      const text = (node.data ?? '').replace(/\s+/g, ' ');
      if (text.startsWith(' ')) gap ||= ' ';
      if (text.trim()) {
        const part = (length > 0 ? gap : '') + text.trim();
        parts.push(part);
        length += part.length;
        gap = text.endsWith(' ') ? ' ' : '';
      }
      return;
    }
    if (!node.children || SKIPPED_ELEMENTS.has(node.name ?? '')) return false;

    const edge = INLINE_ELEMENTS.has(node.name ?? '') ? '' : '\n';
    gap = edge || gap;
    const card = { start: length, end: length };
    if (isCard(node)) cards.push(card);
    return () => {
      gap = edge || gap;
      card.end = length;
    };
  });

  return { text: parts.join(''), cards };
}

/**
 * Pick what a model needs to find the recipe: titles and descriptions, recipe
 * and video data, then the visible text. A recipe card moves ahead of the text
 * when the page is too long to send whole.
 */
export function extractPageText(html: string, limit: number): string {
  const $ = cheerio.load(html);
  const meta = (selector: string) => $(selector).first().attr('content')?.replace(/\s+/g, ' ').trim();
  const summary = new Set([
    $('title').first().text().replace(/\s+/g, ' ').trim(),
    meta('meta[property="og:title"]'),
    meta('meta[name="description"]'),
    meta('meta[property="og:description"]'),
  ]);

  const data: string[] = [];
  const scripts: string[] = [];
  $('script').each((_index, element) => {
    const text = $(element).text().trim();
    if (($(element).attr('type') ?? '').toLowerCase().includes('ld+json')) {
      if (/["/#](?:Recipe|HowTo|VideoObject)"/.test(text)) data.push(text);
    } else if (/ingredient/i.test(text)) {
      // Some pages keep the recipe only in script data.
      scripts.push(text);
    }
  });

  const cardElements = new Set<unknown>($(RECIPE_CARDS).toArray());
  const { text, cards } = readableText($.root()[0] as PageNode, (node) => cardElements.has(node));
  let card = { start: 0, end: 0 };
  if (text.length > limit / 2) {
    // The longest is the recipe itself; short ones are links to other recipes.
    const size = ({ start, end }: typeof card) => end - start;
    for (const candidate of cards) {
      if (size(candidate) > size(card) && size(candidate) <= limit / 2) card = candidate;
    }
  }

  return [
    [...summary].filter(Boolean).join('\n'),
    data.join('\n').slice(0, JSON_LD_LIMIT),
    text.slice(card.start, card.end).trim(),
    text,
    ...scripts,
  ].filter(Boolean).join('\n\n').slice(0, limit);
}
