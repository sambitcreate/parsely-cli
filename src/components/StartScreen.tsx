import React, { useContext, useEffect, useLayoutEffect, useState } from 'react';
import { useLineEditor } from '../hooks/useLineEditor.js';
import { useScreenKeys } from '../hooks/useScreenKeys.js';
import { PARSELY_API_KEY_PREFIX } from '../services/credentials.js';
import type { CookbookRecipeSummary } from '../services/parsely-client.js';
import { hasTextStyles, type ThemeMode } from '../theme.js';
import { Canvas } from '../ui/canvas.js';
import type { Line } from '../ui/line-editor.js';
import { drawField, drawHeader, drawKeys, drawLogo, themeHint, type AccountStatus, type KeyHint } from '../ui/parts.js';
import { readDroppedPath } from '../utils/dropped-path.js';
import { formatMinutes, getUrlHost, normalizeRecipeUrl, sanitizeTerminalText } from '../utils/helpers.js';
import { looksLikeLocalFilePath } from '../utils/input.js';
import { isCtrlShortcut } from '../utils/shortcuts.js';
import { fitLines, fitText, getWidth, wrapText } from '../utils/text-layout.js';
import { Screen, ThemeModeContext } from './Screen.js';

const MAX_WIDTH = 60;
const MAX_ROWS = 6;
const MAX_NOTICE_LINES = 4;
const SEARCH_DELAY_MS = 350;
const MIN_SEARCH_LENGTH = 2;
/** The most the server accepts. */
const MAX_SEARCH_LENGTH = 200;

export type Typed =
  | { kind: 'nothing' }
  | { kind: 'search'; query: string }
  /** `input` is the link or path in the text, and `from` names the site or file. */
  | { kind: 'recipe'; input: string; from: string }
  | { kind: 'key' };

/** The web address in the text. Chats and mail put words, quotes, or brackets around it. */
function findLink(text: string): string | undefined {
  if (/^https?:\/\/\S+$/i.test(text)) return text;
  const [link, ...others] = text.match(/https?:\/\/[^\s<>"\u201c\u201d]+/gi) ?? [];
  if (!link || others.length > 0) return undefined;
  return link.replace(link.includes('(') ? /[.,;:!?'\]}]+$/ : /[.,;:!?')\]}]+$/, '');
}

/** What Enter should do with the typed text. */
export function readTyped(text: string): Typed {
  const typed = readDroppedPath(text);
  if (!typed) return { kind: 'nothing' };
  // A pasted key must never be searched for or shown.
  if (typed.includes(PARSELY_API_KEY_PREFIX)) return { kind: 'key' };
  if (/^data:/i.test(typed)) return { kind: 'recipe', input: typed, from: 'pasted data' };
  if (looksLikeLocalFilePath(typed) || /^file:/i.test(typed)) {
    return { kind: 'recipe', input: typed, from: typed.split(/[\\/]/).filter(Boolean).at(-1) ?? typed };
  }
  const link = findLink(typed);
  if (link || /^[a-z][a-z\d+.-]*:\/\//i.test(typed) || /^[^\s/]+\.\p{L}{2,}(?::\d+)?(?:[/?#]\S*)?$/iu.test(typed)) {
    const input = link ?? typed;
    return { kind: 'recipe', input, from: getUrlHost(normalizeRecipeUrl(input) ?? input) };
  }
  return { kind: 'search', query: typed };
}

function matches({ title, tags }: CookbookRecipeSummary, query: string): boolean {
  const wanted = query.toLowerCase();
  return [title, ...tags].some((text) => text.toLowerCase().includes(wanted));
}

export interface StartView {
  account: AccountStatus;
  line: Line;
  typed: Typed;
  recipes: CookbookRecipeSummary[];
  selected: number;
  /** True until the list for the typed text has arrived. */
  loading: boolean;
  /** Something went wrong, in place of an empty list. */
  problem?: string;
  /** Enter tries again what failed. */
  canRetry?: boolean;
  /** Something to know about the list. */
  note?: string;
  /** What happened to a recipe after it was left. */
  notice?: string;
  /** False when a key made here would not be used. */
  canSignIn?: boolean;
}

/** `bottom` is the row below the last one that is free. */
function drawRecipes(canvas: Canvas, x: number, y: number, bottom: number, width: number, view: StartView): void {
  const { recipes, selected, typed, note } = view;
  const wide = width === MAX_WIDTH;
  const inner = width - 6;
  const heading = typed.kind === 'search' ? 'In your cookbook' : 'Recent';
  const room = Math.max(1, Math.min(MAX_ROWS, bottom - y - 3 - (note ? 1 : 0)));

  if (recipes.length === 0) {
    const message = view.problem
      ?? (view.loading ? 'Loading\u2026'
        : typed.kind !== 'search' ? 'No recipes yet. Paste a link to get your first one.'
          : typed.query.length < MIN_SEARCH_LENGTH ? 'Keep typing to search your cookbook.' : `Nothing saved matches "${typed.query}".`);
    const lines = fitLines(wrapText(message, inner), room, inner);
    canvas.panel(x, y, width, lines.length + 3, 'panel');
    canvas.text(x + 3, y + 1, heading, { fg: 'muted' });
    lines.forEach((line, index) => canvas.text(x + 3, y + 2 + index, line, { fg: view.problem ? 'error' : 'ink' }));
    return;
  }

  const first = Math.max(0, Math.min(selected - room + 1, recipes.length - room));
  const shown = recipes.slice(first, first + room);
  canvas.panel(x, y, width, shown.length + (note ? 4 : 3), 'panel');
  if (note) canvas.text(x + 3, y + 2 + shown.length, fitText(note, inner), { fg: 'muted' });
  canvas.text(x + 3, y + 1, heading, { fg: 'muted' });
  if (recipes.length > room) {
    const position = `${selected + 1}/${recipes.length}`;
    canvas.text(x + width - 3 - position.length, y + 1, position, { fg: 'muted' });
  }

  shown.forEach((recipe, index) => {
    const row = y + 2 + index;
    const active = first + index === selected;
    const on = (fg: 'ink' | 'heart' | 'accent' | 'muted') => ({ fg: active ? 'onAction' as const : fg });
    if (active) canvas.fill(x + 1, row, width - 2, 1, 'action');
    if (active && !hasTextStyles()) canvas.text(x + 1, row, '>', on('ink'));

    const time = recipe.totalTimeMinutes ? formatMinutes(recipe.totalTimeMinutes) : '';
    canvas.text(x + width - 3 - getWidth(time), row, time, on('muted'));
    const tag = wide ? fitText(recipe.tags[0] ?? '', 14) : '';
    const tagX = x + width - 13 - getWidth(tag);
    canvas.text(tagX, row, tag, on('accent'));

    const end = tag ? tagX : x + width - 3 - getWidth(time);
    const heart = recipe.isFavorite ? ' \u2665' : '';
    const title = fitText(recipe.title, end - (x + 3) - (tag || time ? 2 : 0) - getWidth(heart));
    canvas.text(canvas.text(x + 3, row, title, { ...on('ink'), bold: true }), row, heart, on('heart'));
  });
}

export function drawStart(width: number, height: number, mode: ThemeMode, view: StartView): Canvas {
  const canvas = new Canvas(width, height);
  const { account, typed } = view;
  const signedOut = account === 'signed-out';
  drawHeader(canvas, account);

  const boxWidth = Math.min(MAX_WIDTH, canvas.width - 4);
  const noticeLines = view.notice ? wrapText(view.notice, boxWidth) : [];
  const noticeHeight = noticeLines.length > 0 ? Math.min(MAX_NOTICE_LINES, noticeLines.length) + 1 : 0;

  const tall = height >= 18 + noticeHeight;
  if (tall) drawLogo(canvas, 3);
  let y = tall ? 7 : 2;
  const x = Math.floor((canvas.width - boxWidth) / 2);
  drawField(canvas, {
    x, y, width: boxWidth, line: view.line, button: '\u2192', masked: typed.kind === 'key',
    placeholder: signedOut ? 'Paste a recipe link' : boxWidth === MAX_WIDTH ? 'Paste a link, or search your cookbook' : 'Paste a link, or search',
  });
  y += 3;

  // The lowest windows show no shortcuts, which leaves their rows.
  const bottom = canvas.height - (canvas.height < 11 ? 0 : 3);
  const listBottom = bottom - noticeHeight;

  let enter = '';
  let signInHidden = false;
  if (typed.kind === 'recipe' || typed.kind === 'key') {
    const [label, action] = typed.kind === 'key'
      ? ['Sign in with this key', 'sign in']
      : [`+ Get recipe from ${typed.from}`, 'get'];
    const text = fitText(label, boxWidth - 8);
    canvas.panel(x, y, getWidth(text) + 8, 3, 'add');
    canvas.text(x + 4, y + 1, text, { fg: 'onAdd', bold: true });
    enter = action;
    y += 3;
  } else if (signedOut) {
    const button = view.canSignIn === false ? 0 : 1;
    const message = view.problem
      ?? (typed.kind === 'search' ? 'That is not a link. Sign in to search your cookbook.' : 'Sign in to see and search your cookbook here.');
    const panelWidth = Math.min(boxWidth, getWidth(message) + 6);
    const lines = wrapText(message, panelWidth - 6);
    const panelX = Math.floor((canvas.width - panelWidth) / 2);
    if (tall) {
      canvas.center(y, fitText('Get the ingredients, directions, and timing from a link.', boxWidth), { fg: 'muted' });
      y += 2;
    }
    canvas.panel(panelX, y, panelWidth, lines.length + 2 + 2 * button, 'panel');
    lines.forEach((line, index) => canvas.text(panelX + 3, y + 1 + index, line, { fg: view.problem ? 'error' : 'ink' }));
    if (button) {
      signInHidden = y + lines.length + 2 >= canvas.height - 2;
      canvas.text(panelX + 3, y + lines.length + 2, ' ctrl+l sign in ', { fg: 'onAction', bg: 'action', bold: true });
    }
    y += lines.length + 2 + 2 * button;
  } else if (noticeHeight === 0 || listBottom - y >= 4) {
    drawRecipes(canvas, x, y, listBottom, boxWidth, view);
    y = listBottom;
    if (view.recipes.length > 0) enter = 'open';
    else if (view.canRetry) enter = 'try again';
  }
  const shownNotice = fitLines(noticeLines, Math.max(0, Math.min(MAX_NOTICE_LINES, bottom - y)), boxWidth);
  shownNotice.forEach((line, index) => {
    canvas.center(bottom - shownNotice.length + index, line, { fg: 'error', bold: true });
  });

  drawKeys(canvas, [
    ...(enter === 'open' ? [['\u2191\u2193', 'choose'] as KeyHint] : []),
    ...(enter ? [['enter', enter] as KeyHint] : []),
    ...(signInHidden ? [['ctrl+l', 'sign in'] as KeyHint] : []),
    ...(typed.kind !== 'nothing' ? [['esc', 'clear'] as KeyHint] : view.notice ? [['esc', 'dismiss'] as KeyHint] : []),
    ['ctrl+c', 'exit'],
    ...themeHint(mode),
  ]);
  return canvas;
}

/** What was typed and chosen, to find again when coming back to this screen. */
export interface StartInput {
  text: string;
  selectedId?: string;
}

export interface StartScreenProps {
  width: number;
  height: number;
  account: AccountStatus;
  /** Whether signing in, perhaps with another key, helps. */
  needsSignIn: boolean;
  /** The newest recipes, or null while they load. */
  recent: CookbookRecipeSummary[] | null;
  problem?: string;
  notice?: string;
  initialInput: StartInput;
  onInput: (input: StartInput) => void;
  /** Results of earlier searches. */
  searched: Map<string, CookbookRecipeSummary[]>;
  search: (query: string, signal: AbortSignal) => Promise<CookbookRecipeSummary[]>;
  onGetRecipe: (input: string) => void;
  onOpenRecipe: (recipe: CookbookRecipeSummary) => void;
  /** Loads the recent list again after it failed. */
  onRetry: () => void;
  /** With the key, when one was pasted here. */
  onSignIn: (apiKey?: string) => void;
  onDismissNotice: () => void;
}

interface Answer {
  query: string;
  recipes: CookbookRecipeSummary[];
  problem?: string;
  /** The search can work the next time. */
  failed?: boolean;
}

export function StartScreen({
  width, height, account, needsSignIn, recent, problem, notice, initialInput, onInput, searched, search,
  onGetRecipe, onOpenRecipe, onRetry, onSignIn, onDismissNotice,
}: StartScreenProps) {
  const mode = useContext(ThemeModeContext);
  const editor = useLineEditor(initialInput.text);
  const typed = readTyped(editor.text);
  const query = account === 'signed-in' && typed.kind === 'search' ? typed.query : '';
  const [found, setFound] = useState<Answer | undefined>(() => {
    const recipes = searched.get(query);
    return recipes && { query, recipes };
  });
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState(initialInput.selectedId);

  useEffect(() => {
    // The recent list answers short searches. The server allows a limited number of requests an hour.
    if (query.length < MIN_SEARCH_LENGTH) return undefined;
    if (query.length > MAX_SEARCH_LENGTH) {
      setFound({ query, recipes: [], problem: 'That is too long to search for. Paste a link or a file path.' });
      return undefined;
    }
    const known = searched.get(query);
    if (known) {
      setFound({ query, recipes: known });
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      search(query, controller.signal).then((recipes) => {
        searched.set(query, recipes);
        if (!controller.signal.aborted) setFound({ query, recipes });
      }, (error: unknown) => {
        if (controller.signal.aborted) return;
        const reason = error instanceof Error ? sanitizeTerminalText(error.message) : 'The search failed.';
        setFound({ query, recipes: [], problem: reason, failed: true });
      });
    }, SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, search, searched, attempt]);

  const local = (recent ?? []).filter((recipe) => !query || matches(recipe, query));
  const answer = query && found?.query === query ? found : undefined;
  // The server also looks inside recipes, so its list replaces the local one unless it failed.
  const recipes = answer && !answer.problem ? answer.recipes : local;
  const selected = Math.max(0, recipes.findIndex((recipe) => recipe.recipeId === selectedId));
  const canRetry = recipes.length === 0 && (query ? answer?.failed === true : typed.kind === 'nothing' && Boolean(problem));

  // Another list can arrive at any moment, and Enter must still open the recipe that was marked.
  const markedId = recipes[selected]?.recipeId;
  useEffect(() => {
    if (markedId && markedId !== selectedId) setSelectedId(markedId);
  });

  const { text } = editor;
  useLayoutEffect(() => onInput({ text, selectedId }), [onInput, text, selectedId]);

  useScreenKeys((input, key) => {
    if (isCtrlShortcut(input, key, 'l')) {
      if (needsSignIn) onSignIn();
      return;
    }
    if (key.escape) {
      if (editor.current()) {
        editor.clear();
        setSelectedId(undefined);
      } else {
        onDismissNotice();
      }
      return;
    }
    if (key.upArrow || key.downArrow) {
      const next = recipes[selected + (key.upArrow ? -1 : 1)];
      if (next) setSelectedId(next.recipeId);
      return;
    }
    if (!key.return) {
      const before = editor.current();
      editor.edit(input, key);
      if (editor.current() !== before) setSelectedId(undefined);
      return;
    }
    const now = readTyped(editor.current());
    if (now.kind === 'recipe') onGetRecipe(now.input);
    else if (now.kind === 'key') onSignIn(editor.current().trim());
    // Enter can arrive before the list for the latest letters is drawn. Use only what is on screen.
    else if (account !== 'signed-in' || editor.current() !== text) return;
    else if (recipes[selected]) onOpenRecipe(recipes[selected]);
    else if (canRetry && query) {
      setFound(undefined);
      setAttempt((count) => count + 1);
    } else if (canRetry) onRetry();
  });

  return (
    <Screen
      canvas={drawStart(width, height, mode, {
        account,
        line: editor.line,
        typed,
        recipes,
        selected,
        loading: query.length >= MIN_SEARCH_LENGTH ? !answer : !problem && recent === null,
        problem: answer ? answer.problem : problem,
        canRetry,
        note: answer?.failed ? 'Only recent recipes. The search failed.' : undefined,
        notice,
        canSignIn: needsSignIn,
      })}
    />
  );
}
