import React, { useContext, useEffect, useState } from 'react';
import { useScreenKeys } from '../hooks/useScreenKeys.js';
import {
  ingredientRows, instructionRows, recipeVideoUrl, yieldRows, type RecipeRow,
} from '../services/recipe-format.js';
import type { NutritionInfo, Recipe } from '../services/scraper.js';
import type { ThemeMode } from '../theme.js';
import { Canvas, type Span, type TextStyle } from '../ui/canvas.js';
import { drawKeys, themeHint, type KeyHint } from '../ui/parts.js';
import { formatMinutes } from '../utils/helpers.js';
import { fitLines, fitText, getWidth, wrapText } from '../utils/text-layout.js';
import { Screen, ThemeModeContext } from './Screen.js';

const SIDE_BY_SIDE_WIDTH = 84;
const MAX_WIDTH = 132;
const NARROW_MARGIN = 2;

export interface RecipeNotice {
  tone: 'info' | 'success' | 'error';
  message: string;
}

const SAVE_STATES = {
  saved: ['\u25cf Saved to your cookbook', '\u25cf Saved'],
  saving: ['Saving to your cookbook\u2026', 'Saving\u2026'],
  unsaved: ['\u25cb Not saved', '\u25cb Not saved'],
} as const;

export interface RecipeView {
  recipe: Recipe;
  /** The site or file it comes from. */
  from?: string;
  saving?: boolean;
  /** Saving is only possible after signing in. */
  needsSignIn?: boolean;
  notice?: RecipeNotice | null;
  /** Rows scrolled past. */
  offset?: number;
}

type Row = Span[];

const FRACTION = '\\d*\\s?[\\u00bc-\\u00be\\u2150-\\u215e]|\\d+(?:[.,]\\d+)?(?:\\s\\d+)?(?:\\s?[/\\u2044]\\s?\\d+)?';
const UNIT = '(?:cups?|tbsps?|tablespoons?|tsps?|teaspoons?|oz|ounces?|lbs?|pounds?|kg|g|grams?|ml|l|liters?|litres?'
  + '|cloves?|cans?|sticks?|pinch(?:es)?|slices?|sprigs?|stalks?|heads?|bunch(?:es)?)';
const AMOUNT = new RegExp(`^(?:${FRACTION})(?:\\s?(?:-|\\u2013|to)\\s?(?:${FRACTION}))?(?:\\s?${UNIT}\\b\\.?)?(?=\\s)`, 'iu');

/** The amount an ingredient line starts with, such as "1 1/2 cups". */
export function leadingAmount(text: string): string {
  return AMOUNT.exec(text)?.[0] ?? '';
}

function wrapped(text: string, width: number, style?: TextStyle): Row[] {
  return wrapText(text, width).map((line) => [{ text: line, ...style }]);
}

function heading(text: string): Row[] {
  return [[{ text, bold: true }], []];
}

/** Rows with a marker in front, and the headings of their sections. */
function listRows(
  rows: RecipeRow[],
  width: number,
  { marker, gap, first }: { marker: (index: number) => Span; gap: boolean; first?: (line: string, text: string) => Row },
): Row[] {
  return rows.flatMap(({ text, heading: section }, index) => {
    const mark = marker(index);
    const indent = getWidth(mark.text);
    const lines = wrapText(text, Math.max(1, width - indent));
    return [
      ...(section ? [...(index > 0 && !gap ? [[]] : []), ...wrapped(section, width, { fg: 'muted', bold: true })] : []),
      ...lines.map((line, row): Row => (row === 0
        ? [mark, ...(first?.(line, text) ?? [{ text: line }])]
        : [{ text: ' '.repeat(indent) + line }])),
      ...(gap ? [[]] : []),
    ];
  });
}

function fields(items: Array<[label: string, value: string]>, width: number): Row[] {
  const rows: Row[] = [];
  let used = Infinity;
  for (const [label, value] of items) {
    const size = getWidth(`${label} ${value}`);
    const spans: Row = [{ text: `${label} `, fg: 'muted' }, { text: value, bold: true }];
    if (used + 3 + size <= width) {
      rows.at(-1)!.push({ text: '   ' }, ...spans);
      used += 3 + size;
    } else if (size <= width) {
      rows.push(spans);
      used = size;
    } else {
      rows.push(...wrapped(`${label} ${value}`, width));
      used = Infinity;
    }
  }
  return rows;
}

const NUTRITION: Array<[label: string, key: keyof NutritionInfo]> = [
  ['Calories', 'calories'], ['Fat', 'fatContent'], ['Protein', 'proteinContent'], ['Carbs', 'carbohydrateContent'],
  ['Fiber', 'fiberContent'], ['Sugar', 'sugarContent'], ['Sodium', 'sodiumContent'],
];

function aboutRows(recipe: Recipe, from: string | undefined, width: number): Row[] {
  const times: Array<[string, number]> = [['Prep', recipe.prepTime], ['Cook', recipe.cookTime], ['Total', recipe.totalTime]];
  const facts = [
    ...times.filter(([, minutes]) => minutes > 0).map(([label, minutes]): [string, string] => [label, formatMinutes(minutes)]),
    ...yieldRows(recipe).map(({ label, value }): [string, string] => [label, value]),
  ];
  const source = from || (recipe.isPrivate ? 'Private to you' : '');
  const nutrition = NUTRITION.flatMap(([label, key]): Array<[string, string]> => {
    const value = recipe.nutrition?.[key];
    return value ? [[label, value]] : [];
  });
  const video = recipeVideoUrl(recipe);
  const ingredients = ingredientRows(recipe);

  return [
    ...wrapped(recipe.name?.trim() || 'Untitled recipe', width, { bold: true }),
    ...(recipe.tags?.length ? wrapped(recipe.tags.join(', '), width, { fg: 'accent' }) : []),
    [],
    ...fields(facts, width),
    ...(source ? wrapped(source, width, { fg: 'muted' }) : []),
    ...(facts.length > 0 || source ? [[]] : []),
    ...(recipe.description ? [...wrapped(recipe.description, width, { fg: 'muted' }), []] : []),
    ...heading('Ingredients'),
    ...(ingredients.length > 0
      ? listRows(ingredients, width, {
        marker: () => ({ text: '\u25cb ', fg: 'hint' }),
        gap: false,
        first: (line, text) => {
          const amount = leadingAmount(text.replace(/\s+/g, ' ').trim());
          return amount && line.startsWith(amount)
            ? [{ text: amount, fg: 'accent', bold: true }, { text: line.slice(amount.length) }]
            : [{ text: line }];
        },
      })
      : wrapped('No ingredients were found.', width, { fg: 'muted' })),
    ...(nutrition.length > 0 ? [[], ...heading('Nutrition'), ...fields(nutrition, width)] : []),
    ...(video ? [[], ...heading('Video'), ...wrapped(video, width)] : []),
  ];
}

function stepRows(recipe: Recipe, width: number): Row[] {
  const steps = instructionRows(recipe);
  const digits = String(steps.length).length;
  const notes: Array<[string, string | null | undefined]> = [['Notes', recipe.notes], ['My notes', recipe.personalNotes]];
  const rows = [
    ...heading('Steps'),
    ...(steps.length > 0
      ? listRows(steps, width, {
        marker: (index) => ({ text: `${String(index + 1).padStart(digits)}  `, fg: 'accent', bold: true }),
        gap: true,
      })
      : [...wrapped('No steps were found.', width, { fg: 'muted' }), []]),
    ...notes.flatMap(([title, text]) => (text?.trim()
      ? [...heading(title), ...text.trim().split(/\n+/).flatMap((line) => wrapped(line, width)), []]
      : [])),
  ];
  return rows.slice(0, -1);
}

interface Column {
  x: number;
  width: number;
  rows: Row[];
}

/** Where everything goes. Drawing and scrolling must agree on it, so both ask here. */
function layOut(width: number, height: number, { recipe, from, notice }: RecipeView) {
  const total = Math.min(MAX_WIDTH, width - NARROW_MARGIN * 2);
  const x = Math.floor((width - total) / 2);
  // Below the recipe, so the text that is being read stays where it is.
  const noticeRows = notice ? fitLines(wrapText(notice.message, total - 6), Math.max(3, Math.floor(height / 4)), total - 6) : [];
  const space = height >= 16 ? 1 : 0;
  const top = 2 + space;
  const panelHeight = Math.max(3, height - top - 2 - Math.max(space, noticeRows.length));

  const columns: Column[] = [];
  if (width >= SIDE_BY_SIDE_WIDTH) {
    const left = Math.floor((total - 2) * 0.43);
    const right = total - 2 - left;
    columns.push({ x, width: left, rows: aboutRows(recipe, from, left - 6) });
    columns.push({ x: x + left + 2, width: right, rows: stepRows(recipe, right - 6) });
  } else {
    const inner = Math.max(1, total - 6);
    columns.push({ x, width: total, rows: [...aboutRows(recipe, from, inner), [], ...stepRows(recipe, inner)] });
  }

  const room = panelHeight - 2;
  const maxOffset = Math.max(0, ...columns.map(({ rows }) => rows.length - room));
  return { x, noticeRows, top, panelHeight, room, columns, maxOffset };
}

export function getScrollRange(width: number, height: number, view: RecipeView): { room: number; maxOffset: number } {
  const { room, maxOffset } = layOut(width, height, view);
  return { room, maxOffset };
}

export function drawRecipe(width: number, height: number, mode: ThemeMode, view: RecipeView): Canvas {
  const canvas = new Canvas(width, height);
  const { x: left, noticeRows, top, panelHeight, room, columns, maxOffset } = layOut(width, height, view);
  const offset = Math.min(view.offset ?? 0, maxOffset);

  const back = '\u2190 Cookbook / ';
  const state = view.recipe.saved ? 'saved' : view.saving ? 'saving' : 'unsaved';
  const [long, short] = SAVE_STATES[state];
  const status = [long, short].find((text) => getWidth(back) + 20 + getWidth(text) < width) ?? (width < 24 ? '' : short);
  const statusX = canvas.width - 2 - getWidth(status);
  canvas.line(2, 1, [
    { text: back.slice(0, 2), fg: 'accent', bold: true },
    { text: back.slice(2), fg: 'muted' },
    { text: fitText(view.recipe.name?.trim() || 'Untitled recipe', statusX - 4 - getWidth(back)), bold: true },
  ]);
  canvas.text(statusX - 2, 1, `  ${status}`, state === 'saved' ? { fg: 'accent', bold: true } : { fg: 'muted' });
  noticeRows.forEach((line, index) => {
    canvas.text(left + 3, top + panelHeight + index, line, { fg: view.notice?.tone === 'error' ? 'error' : 'accent', bold: true });
  });

  for (const { x, width: columnWidth, rows } of columns) {
    // Side by side, the shorter column stops at its end while the other one goes on.
    const start = Math.min(offset, Math.max(0, rows.length - room));
    canvas.panel(x, top, columnWidth, panelHeight, 'panel');
    rows.slice(start, start + room).forEach((row, index) => canvas.line(x + 3, top + 1 + index, row));
    if (start + room < rows.length) canvas.text(x + columnWidth - 2, top + panelHeight - 2, '\u2193', { fg: 'hint' });
    if (start > 0) canvas.text(x + columnWidth - 2, top + 1, '\u2191', { fg: 'hint' });
  }

  drawKeys(canvas, [
    ...(maxOffset > 0 ? [['\u2191\u2193', 'scroll'] as KeyHint] : []),
    ['esc', 'back'],
    ...(state === 'unsaved' ? [['s', view.needsSignIn ? 'sign in to save' : 'save'] as KeyHint] : []),
    ['c', 'copy'],
    ['e', 'export'],
    ['q', 'quit'],
    ...themeHint(mode),
  ]);
  return canvas;
}

export function RecipeScreen({ width, height, ...view }: Omit<RecipeView, 'offset'> & { width: number; height: number }) {
  const mode = useContext(ThemeModeContext);
  const [offset, setOffset] = useState(0);
  const { room, maxOffset } = getScrollRange(width, height, view);

  useEffect(() => {
    setOffset((current) => Math.min(current, maxOffset));
  }, [maxOffset]);

  useScreenKeys((input, key) => {
    const page = Math.max(1, room - 1);
    // A held letter can arrive as one piece.
    const letters = /^(?:k+|j+| +)$/.test(input) ? input : '';
    let step = 0;
    if (key.upArrow) step = -1;
    else if (key.downArrow) step = 1;
    else if (key.pageUp) step = -page;
    else if (key.pageDown) step = page;
    else if (letters) step = letters.length * { k: -1, j: 1, ' ': page }[letters[0] as 'k' | 'j' | ' '];
    if (step) setOffset((current) => Math.max(0, Math.min(current + step, maxOffset)));
  });

  return <Screen canvas={drawRecipe(width, height, mode, { ...view, offset })} />;
}
