import * as cheerio from 'cheerio';
import type { NutritionInfo, Recipe, RecipeInstruction, RecipeVideoMetadata } from './scraper.js';
import { isoToMinutes, isValidUrl, sanitizeTerminalText } from '../utils/helpers.js';
import { countServings, DIMENSIONS } from '../utils/servings.js';

type JsonLdNode = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Parse a JSON-LD block, cutting it out of comment or CDATA markers if needed. */
function parseJsonLd(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    const text = raw.match(/^[^[{]*<!\[CDATA\[([\s\S]*)\]\]>/u)?.[1] ?? raw;
    const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
    return JSON.parse(text.slice(Math.max(0, text.search(/[[{]/u)), end + 1));
  }
}

function schemaTypeNames(value: unknown): string[] {
  if (typeof value === 'string') {
    const normalized = value.trim().split(/[/#]/).pop()?.toLowerCase();
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => schemaTypeNames(item));
  }

  return [];
}

function isRecipeType(value: unknown): boolean {
  return schemaTypeNames(value).includes('recipe');
}

/** Collect every Recipe, in page order, and the nodes others refer to by `@id`. */
function collectJsonLd(scripts: string[]): { recipes: JsonLdNode[]; nodesById: Map<string, JsonLdNode> } {
  const recipes: JsonLdNode[] = [];
  const nodesById = new Map<string, JsonLdNode>();
  const sizesById = new Map<string, number>();

  for (const raw of scripts) {
    let data: unknown;
    try {
      data = parseJsonLd(raw);
    } catch {
      continue;
    }

    const candidates: unknown[] = [data];
    const seen = new WeakSet<object>();

    // Use an index-based loop because nested JSON-LD nodes are pushed as we go.
    for (let i = 0; i < candidates.length; i++) {
      const obj = candidates[i];
      if (Array.isArray(obj)) {
        for (const item of obj) candidates.push(item);
        continue;
      }

      if (!isRecord(obj) || seen.has(obj)) {
        continue;
      }

      seen.add(obj);

      if (isRecipeType(obj['@type'])) {
        recipes.push(obj);
      }

      // References repeat the `@id` with little else, so keep the largest node.
      const id = obj['@id'];
      const size = Object.keys(obj).length;
      if (typeof id === 'string' && size > (sizesById.get(id) ?? 0)) {
        nodesById.set(id, obj);
        sizesById.set(id, size);
      }

      if (obj['@graph']) {
        candidates.push(obj['@graph']);
      }

      for (const item of Object.values(obj)) candidates.push(item);
    }
  }

  return { recipes, nodesById };
}

function toList(value: unknown): unknown[] {
  return (Array.isArray(value) ? value : [value]).filter(Boolean);
}

function textWords(text: string): string[] {
  return text
    .replace(/[¼-¾⅐-⅞]/gu, ' $&')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Pick the recipe the page is about. Related recipes and sub-recipes can be
 * longer, so a name in the page titles counts for more than the number of rows,
 * and complete recipes are compared by rows only when they share a name.
 */
function pickRecipe(recipes: JsonLdNode[], pageTitles: string[]): JsonLdNode | null {
  const titles = pageTitles.map((title) => ` ${textWords(title.slice(0, 1_000)).join(' ')} `);
  let best: { recipe: JsonLdNode; name: string; rank: number; rows: number } | null = null;

  for (const recipe of recipes) {
    const ingredients = toList(recipe.recipeIngredient ?? recipe.ingredients).length;
    const steps = stepRows(recipe.recipeInstructions).length;
    const rows = ingredients + steps;
    const complete = ingredients > 0 && steps > 0;
    const name = textWords(normalizeText(recipe.name) ?? '').join(' ');
    const named = name !== '' && titles.some((title) => title.includes(` ${name} `));
    const rank = (rows > 0 ? 4 : 0) + (named ? 2 : 0) + (complete ? 1 : 0);

    if (
      !best
      || rank > best.rank
      || (rank === best.rank && rows > best.rows && (!complete || name === best.name))
    ) {
      best = { recipe, name, rank, rows };
    }
  }

  return best?.recipe ?? null;
}

function findPageTitles($: cheerio.CheerioAPI): string[] {
  return [
    $('title').first().text(),
    $('meta[property="og:title"]').first().attr('content') ?? '',
    $('h1').first().text(),
  ];
}

function toPublicUrl(value: unknown, pageUrl?: string): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const { href } = new URL(value.trim(), pageUrl);
    return isValidUrl(href) ? href : undefined;
  } catch {
    return undefined;
  }
}

/** Follow an `@id` reference to the node it names. */
function resolveNode(value: unknown, nodesById: Map<string, JsonLdNode>): unknown {
  const id = isRecord(value) ? value['@id'] : undefined;
  return (typeof id === 'string' && nodesById.get(id)) || value;
}

/** Find the first public image address in a schema.org `image` value. */
function findImageUrl(
  value: unknown,
  nodesById: Map<string, JsonLdNode>,
  pageUrl?: string,
): string | undefined {
  for (const item of toList(value)) {
    const node = resolveNode(item, nodesById);
    const [address] = toList(isRecord(node) ? node.url ?? node.contentUrl : node);
    const url = toPublicUrl(address, pageUrl);
    if (url) return url;
  }

  return undefined;
}

/** Find the first video with a public address in a schema.org `video` value. */
function findVideo(
  value: unknown,
  nodesById: Map<string, JsonLdNode>,
  pageUrl?: string,
): RecipeVideoMetadata | undefined {
  for (const item of toList(value)) {
    const node = resolveNode(item, nodesById);
    if (!isRecord(node)) continue;

    const video: RecipeVideoMetadata = {
      name: normalizeText(node.name) ?? null,
      description: normalizeText(node.description) ?? null,
      url: toPublicUrl(node.url, pageUrl) ?? null,
      contentUrl: toPublicUrl(node.contentUrl, pageUrl) ?? null,
      embedUrl: toPublicUrl(node.embedUrl, pageUrl) ?? null,
      thumbnailUrl: findImageUrl(node.thumbnailUrl, nodesById, pageUrl) ?? null,
      duration: normalizeText(node.duration) ?? null,
      uploadDate: normalizeText(node.uploadDate) ?? null,
    };
    if (video.contentUrl || video.url || video.embedUrl) return video;
  }

  return undefined;
}

function findPageImage($: cheerio.CheerioAPI, pageUrl?: string): string | undefined {
  return findImageUrl($('meta[property="og:image"]').first().attr('content'), new Map(), pageUrl);
}

const BROWSER_CHECK_TITLE =
  /<title[^<>]*>\s*(?:just a moment|one moment|checking (?:your|the) browser|attention required|verify(?:ing)? (?:that )?you are|are you a (?:human|robot)|(?:robot|security|human) (?:check|verification)|pardon our interruption|access (?:to this page has been )?denied)/i;

export function containsBrowserChallenge(html: string): boolean {
  return html.includes('cf_chl') || html.includes('cf-mitigated') || BROWSER_CHECK_TITLE.test(html);
}

/** Without line ends, which `^` also matches: taking them too would be slow on long runs. */
const INLINE_SPACE = String.raw`[^\S\r\n\u2028\u2029]`;
const SCALE_MARKER = new RegExp(`(^|\\()${INLINE_SPACE}*[123]x${INLINE_SPACE}?[-–—]${INLINE_SPACE}+`, 'gimu');

/**
 * Remove what recipe plugins leave behind: "((100 g))", "(, divided)", and scale
 * markers such as "2x - 1 cup". "2x-4 inch strip" and "1) Mix" stay as they are.
 */
export function tidyRecipeText(input: string): string {
  const text = input
    .replace(SCALE_MARKER, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\( ?,[ ,]*/g, '(');

  const removed = new Set<number>();
  const open: number[] = [];
  let lastMatchedClose = -2;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') {
      open.push(i);
    } else if (text[i] === ')') {
      const start = open.pop();
      if (start === undefined) {
        // A second ")" after a complete pair. A lone one is "1)" or ":)".
        if (lastMatchedClose === i - 1) removed.add(i);
        continue;
      }
      lastMatchedClose = i;
      if (text[start + 1] === '(') removed.add(start).add(i);
    }
  }
  for (const start of open) {
    if (text[start + 1] === '(') removed.add(start);
  }

  return text.split('').filter((_char, index) => !removed.has(index)).join('').trim();
}

/** No single text in a recipe is this long, and reading one takes time. */
const TEXT_LIMIT = 20_000;
const BLOCK_ELEMENTS = 'br, p, div, li, ul, ol, tr, h1, h2, h3, h4, h5, h6';

/** The text of a value, which may be HTML, with a line for each block in it. */
function readLines(value: unknown, limit = TEXT_LIMIT): string[] {
  if (typeof value !== 'string') return [];

  // Half of a character pair makes the HTML parser throw.
  let text = value.trim().slice(0, limit).replace(/\p{Surrogate}/gu, '');
  const hasTags = /<[a-z/!]/i.test(text);
  if (hasTags || text.includes('&')) {
    // The source of HTML is often wrapped in the middle of a sentence.
    const $ = cheerio.load(`<body>${hasTags ? text.replace(/\s+/g, ' ') : text}</body>`);
    $(BLOCK_ELEMENTS).before('\n').after('\n');
    text = $('body').text();
  }
  return sanitizeTerminalText(text.replace(/\r\n?/g, '\n')).split('\n').filter((line) => line.trim());
}

function normalizeText(value: unknown): string | undefined {
  return tidyRecipeText(readLines(value).join('\n')) || undefined;
}

/** Some pages give a whole list as one text, with a line or paragraph for each row. */
function splitSoleText(value: unknown): string[] | undefined {
  const [text, ...others] = toList(value);
  if (typeof text !== 'string' || others.length > 0) return undefined;
  return readLines(text).map(tidyRecipeText).filter(Boolean);
}

/** What the page files the recipe under. A single text holds several, with commas. */
function readTags({ keywords, recipeCategory, recipeCuisine }: JsonLdNode): string[] | undefined {
  const tags = new Map<string, string>();
  for (const value of [keywords, recipeCategory, recipeCuisine]) {
    for (const item of typeof value === 'string' ? value.split(',') : toList(value)) {
      const tag = normalizeText(item);
      if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
    }
  }
  return tags.size > 0 ? [...tags.values()] : undefined;
}

/** The rating out of five, and how many people gave one. */
function readRating(value: unknown): Pick<Recipe, 'rating' | 'reviewCount'> {
  if (!isRecord(value)) return {};
  const number = (raw: unknown) => {
    const parsed = Number.parseFloat(String(raw).replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const rating = number(value.ratingValue);
  if (!rating || rating < 0) return {};
  const best = number(value.bestRating) ?? 5;
  // A rating up to five with another highest rating is mostly out of five all the same. Parsely keeps it too.
  const worst = number(value.worstRating) ?? (rating > 5 ? 0 : undefined);
  const scaled = best !== 5 && worst !== undefined && best > worst ? ((rating - worst) / (best - worst)) * 5 : rating;
  const count = Number.parseInt(String(value.ratingCount ?? value.reviewCount).replace(/[,.\s](?=\d{3}(?!\d))/g, ''), 10);
  return { rating: Math.round(Math.min(5, Math.max(0, scaled)) * 100) / 100, reviewCount: count > 0 ? count : undefined };
}

/** Where WP Recipe Maker, Tasty Recipes, Mediavine Create and others put notes. */
const NOTES = '.wprm-recipe-notes-container, .wprm-recipe-notes, .tasty-recipes-notes, .mv-create-notes, '
  + '.wpzoom-rcb-notes, .recipe-card-notes, .recipe-notes';
/** What Parsely keeps of them. */
const NOTES_LIMIT = 5_000;

function tidyNotes(lines: string[]): string | undefined {
  const rows = lines.map(tidyRecipeText).filter(Boolean);
  if (/^(?:(?:recipe|chef|cook)(?:['\u2019]?s)?\s+)?notes?\s*:?$/i.test(rows[0] ?? '')) rows.shift();
  return rows.join('\n').slice(0, NOTES_LIMIT).trim() || undefined;
}

/** The notes in the recipe data, or else the longest on the page. */
function readNotes(data: unknown, $: cheerio.CheerioAPI): string | undefined {
  const own = tidyNotes(toList(data).flatMap((text) => readLines(text)));
  if (own) return own;

  let longest: string | undefined;
  $(NOTES).each((_index, element) => {
    const notes = $(element).clone();
    notes.find('script, style, noscript, svg, button, form, iframe').remove();
    notes.find('ol').each((_list, list) => {
      $(list).children('li').each((index, item) => { $(item).prepend(`${index + 1}. `); });
    });
    // In an element, line ends in the source are only spaces.
    const text = tidyNotes(readLines(`<p>${notes.html()}</p>`, NOTES_LIMIT * 20));
    if (text && text.length > (longest?.length ?? 0)) longest = text;
  });
  return longest;
}

function normalizeSectionName(value: unknown): string | undefined {
  const name = normalizeText(value)?.replace(/\s*:$/u, '');
  return name && !/^ingredients?$/iu.test(name) ? name : undefined;
}

/** "Step 1", "\u00c9tape 1", "Paso n.\u00ba 1", "Step 1 of 4" or "1\ub2e8\uacc4". */
const ONLY_COUNTS = /^(?:(?:\p{L}+\.?\s*)?(?:(?:n[o.]*|nr\.?|numero|number|#)\s*)?\d+(?:\s*(?:\/|of|von|de|di|sur)\s*\d+)?|\d+\p{L}+)$/iu;

/** Put the heading of a step before its text, unless the text has one or it only counts. */
function withStepName(name: string | undefined, text: string): string {
  if (!name) return text;
  const words = textWords(name);
  const counts = ONLY_COUNTS.test(name.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[\s.:)]+$/, ''));
  if (words.length === 0 || counts || textWords(text).join(' ').includes(words.join(' '))) return text;
  // The same heading in slightly other words: "Cook Bacon" and "Cook the Bacon: In a pot...".
  const ownHeading = textWords(/^\S+(?: \S+){0,5}?:(?= )/.exec(text)?.[0] ?? '');
  if (ownHeading.some((word) => word.length > 3 && words.includes(word))) return text;
  return /[.:!?]$/.test(name) ? `${name} ${text}` : `${name}: ${text}`;
}

interface StepRow {
  text: string;
  section?: string;
}

const MAX_STEP_DEPTH = 10;

/** Every step in a schema.org `recipeInstructions` value, with the name of the HowToSection around it. */
function stepRows(value: unknown, section?: string, depth = 0): StepRow[] {
  if (depth > MAX_STEP_DEPTH) return [];
  if (Array.isArray(value)) return value.flatMap((item) => stepRows(item, section, depth + 1));
  if (!isRecord(value)) {
    const text = normalizeText(value);
    return text ? [{ text, section }] : [];
  }

  const isSection = schemaTypeNames(value['@type']).includes('howtosection');
  const within = isSection ? normalizeSectionName(value.name) ?? section : section;
  const text = normalizeText(value.text);
  const rows = [
    ...(text ? [{ text, section: within }] : []),
    ...stepRows(value.itemListElement ?? value.item, within, depth + 1),
  ];
  if (isSection) return rows;

  const name = normalizeText(value.name);
  const [first, ...rest] = rows;
  if (first) return [{ ...first, text: withStepName(name, first.text) }, ...rest];
  return name ? [{ text: name, section }] : [];
}

function normalizeInstructions(value: unknown): RecipeInstruction[] | undefined {
  const lines = splitSoleText(value);
  const steps = lines
    ? lines.map((line) => (lines.length > 1 ? line.replace(/^\d{1,2}[.)]\s+/, '') : line))
    : stepRows(value).map((row) => (row.section ? row : row.text));

  return steps.length > 0 ? steps : undefined;
}

function parseTimeField(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 100) return 0;
    const mins = isoToMinutes(trimmed);
    if (mins >= 0) return mins;

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return Math.max(0, Math.round(numeric));

    const days = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:d|day|days)\b/iu);
    const hours = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/iu);
    const minutes = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/iu);
    const seconds = parseDurationPart(trimmed, /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/iu);
    const total = days * 1440 + hours * 60 + minutes + seconds / 60;
    return total > 0 ? Math.ceil(total) : 0;
  }
  return 0;
}

function parseDurationPart(value: string, pattern: RegExp): number {
  const match = value.match(pattern);
  if (!match) return 0;

  const parsed = Number.parseFloat(match[1] ?? '0');
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Read how many a recipe makes. Returns 0 when it does not say. */
function parseServings(value: unknown): number {
  if (Array.isArray(value)) {
    const counts = value.map((item) => ({ item, count: parseServings(item) })).filter(({ count }) => count > 0);
    const people = counts.find(({ item }) => /\b(?:servings?|serves|people|persons?|dozen)\b/i.test(findYieldText(item) ?? ''));
    return (people ?? counts[0])?.count ?? 0;
  }
  if (isRecord(value)) return parseServings(value.value ?? value.minValue);

  return countServings(typeof value === 'number' ? String(value) : normalizeText(value) ?? '');
}

/** The yield in words, such as "12 muffins". A bare number is only `servings`. */
function findYieldText(value: unknown): string | undefined {
  const texts = toList(value)
    .map((item) => normalizeText(
      isRecord(item) ? [item.value ?? item.minValue, item.unitText].filter(Boolean).join(' ') : item,
    ))
    .filter((text) => text && /\p{L}/u.test(text.replace(DIMENSIONS, '')));
  return texts.find((text) => parseServings(text) > 0) ?? texts[0];
}

function normalizeNutrition(value: unknown): NutritionInfo | null {
  if (!isRecord(value)) return null;
  const raw = value as Record<string, unknown>;

  const pick = (key: string): string | null => {
    const v = raw[key];
    if (typeof v === 'string') return normalizeText(v) ?? null;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (isRecord(v)) {
      const nested = v['value'];
      if (typeof nested === 'string') return normalizeText(nested) ?? null;
      if (typeof nested === 'number' && Number.isFinite(nested)) return String(nested);
    }
    return null;
  };

  const info: NutritionInfo = {
    calories: pick('calories'),
    fatContent: pick('fatContent'),
    proteinContent: pick('proteinContent'),
    carbohydrateContent: pick('carbohydrateContent'),
    fiberContent: pick('fiberContent'),
    sugarContent: pick('sugarContent'),
    sodiumContent: pick('sodiumContent'),
  };

  const hasAny = Object.values(info).some(Boolean);
  return hasAny ? { ...info, servingSize: pick('servingSize') } : null;
}

function recipeYield(recipe: Record<string, unknown>): unknown {
  return recipe.recipeYield ?? recipe.yield ?? recipe.servings;
}

function normalizeRecipe(recipe: Record<string, unknown>): Recipe {
  const ingredientSource = recipe.recipeIngredient ?? recipe.ingredients;
  const recipeIngredient = splitSoleText(ingredientSource) ?? toList(ingredientSource)
    .map((item) => normalizeText(item))
    .filter((item): item is string => Boolean(item));

  const prepTime = parseTimeField(recipe.prepTime);
  const cookTime = parseTimeField(recipe.cookTime);
  const totalTime = parseTimeField(recipe.totalTime) ||
    (prepTime || cookTime ? prepTime + cookTime : 0);

  return {
    name: normalizeText(recipe.name),
    description: normalizeText(recipe.description),
    prepTime,
    cookTime,
    totalTime,
    servings: parseServings(recipeYield(recipe)),
    recipeIngredient: recipeIngredient.length > 0 ? recipeIngredient : undefined,
    recipeInstructions: normalizeInstructions(recipe.recipeInstructions),
    nutrition: normalizeNutrition(recipe.nutrition),
    tags: readTags(recipe),
    source: 'browser',
  };
}

interface PageNode {
  type: string;
  name?: string;
  data?: string;
  children?: PageNode[];
}

/**
 * Visit a node and everything in it, in page order. `enter` may return a function
 * to call on the way out, or false to skip what is inside.
 */
function walkPage(root: PageNode, enter: (node: PageNode) => (() => void) | false | void): void {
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

/** Ingredient lists of WP Recipe Maker, Tasty Recipes, and Mediavine Create. */
const INGREDIENT_LISTS = '.wprm-recipe-ingredients-container, .tasty-recipes-ingredients, .mv-create-ingredients';

interface IngredientRow {
  text: string;
  section?: string;
}

/**
 * Recipe data has no ingredient sections, so read them from the page. Returns
 * them only if every row of a list on the page is the same ingredient.
 */
function findIngredientRowSections(
  $: cheerio.CheerioAPI,
  ingredients: string[],
): Array<string | undefined> | undefined {
  const lists = new Set<unknown>($(INGREDIENT_LISTS).toArray());
  if (lists.size === 0) return undefined;

  const groups = new Set<unknown>($('.wprm-recipe-ingredient-group').toArray());
  const wanted = ingredients.map((ingredient) => [...new Set(textWords(ingredient))]);
  let found: Array<string | undefined> | undefined;
  let rows: IngredientRow[] | null = null;
  let section: string | undefined;
  let line: { text: string; bold: boolean } | null = null;
  let boldDepth = 0;

  const isWanted = (row: IngredientRow, index: number) => {
    const words = new Set(textWords(row.text));
    return wanted[index]!.every((word) => words.has(word));
  };

  // One pass, because lists and rows can sit inside each other.
  walkPage($.root()[0] as PageNode, (node) => {
    if (found || node.type === 'script' || node.type === 'style') return false;

    if (!rows) {
      if (!lists.has(node)) return;
      const listRows: IngredientRow[] = [];
      rows = listRows;
      section = undefined;
      return () => {
        rows = null;
        if (listRows.length === wanted.length && listRows.some((row) => row.section) && listRows.every(isWanted)) {
          found = listRows.map((row) => row.section);
        }
      };
    }

    if (line) {
      if (node.type === 'text') {
        line.text += node.data ?? '';
        if (boldDepth === 0 && node.data?.trim()) line.bold = false;
      } else if (node.name === 'strong' || node.name === 'b') {
        boldDepth += 1;
        return () => { boldDepth -= 1; };
      }
      return;
    }

    if (groups.has(node)) section = undefined;
    if (!/^(?:h[2-6]|li|p)$/.test(node.name ?? '')) return;

    const current = { text: '', bold: true };
    line = current;
    return () => {
      line = null;
      const text = current.text.replace(/\s+/g, ' ').trim();
      if (node.name === 'li') {
        if (text) rows?.push({ text, section });
      } else if (node.name !== 'p' || (text && (current.bold || text.endsWith(':')))) {
        section = normalizeSectionName(text);
      }
    };
  });

  return found;
}

/** An item that the page describes with `itemprop` attributes, as if it were recipe data in a script. */
function readMicrodata($: cheerio.CheerioAPI, scope: ReturnType<cheerio.CheerioAPI>): JsonLdNode {
  const node: Record<string, unknown[]> = {};
  scope.find('[itemprop]').each((_index, element) => {
    const found = $(element);
    if (found.parent().closest('[itemscope]')[0] !== scope[0]) return;
    const value = found.attr('itemscope') !== undefined
      ? readMicrodata($, found)
      : found.attr('content') ?? found.attr('datetime') ?? found.attr('src') ?? found.attr('href') ?? found.html();
    for (const name of (found.attr('itemprop') ?? '').split(/\s+/)) (node[name] ??= []).push(value);
  });
  const single = Object.entries(node).map(([name, values]) => [name, values.length > 1 ? values : values[0]]);
  return { ...Object.fromEntries(single), '@type': scope.attr('itemtype') };
}

/** `pageUrl` resolves relative image addresses; a local file has none. */
export function extractRecipeFromHtml(html: string, pageUrl?: string): Recipe | null {
  const $ = cheerio.load(html);
  const scripts: string[] = [];

  $('script').each((_index, element) => {
    const type = ($(element).attr('type') ?? '').toLowerCase();
    if (!type.includes('ld+json')) {
      return;
    }

    const text = $(element).text();
    if (text) scripts.push(text);
  });

  const { recipes, nodesById } = collectJsonLd(scripts);
  if (recipes.length === 0) {
    $('[itemscope][itemtype]').each((_index, element) => {
      if (isRecipeType($(element).attr('itemtype'))) recipes.push(readMicrodata($, $(element)));
    });
  }
  const recipe = pickRecipe(recipes, recipes.length > 1 ? findPageTitles($) : []);
  if (!recipe) return null;

  const normalized = normalizeRecipe(recipe);
  const ingredientRowSections = findIngredientRowSections($, normalized.recipeIngredient ?? []);

  return {
    ...normalized,
    yieldText: findYieldText(recipeYield(recipe)),
    ...readRating(resolveNode(recipe.aggregateRating, nodesById)),
    notes: readNotes(recipe.recipeNotes, $),
    video: findVideo(recipe.video, nodesById, pageUrl),
    ingredientRowSections,
    imageUrl: findImageUrl(recipe.image, nodesById, pageUrl) ?? findPageImage($, pageUrl),
  };
}
