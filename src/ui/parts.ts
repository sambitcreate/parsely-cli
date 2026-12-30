import { createRequire } from 'node:module';
import { getColorDepth, type ThemeMode } from '../theme.js';
import { fitText, getWidth, graphemes } from '../utils/text-layout.js';
import type { Canvas } from './canvas.js';
import type { Line } from './line-editor.js';

export const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

const LOGO = [
  '█▀▀▄  ▄▄▄ ▄ ▄  ▄▄▄  ▄▄  █ ▄  ▄',
  '█▀▀  █  █ █▀  ▀▀▄▄ █▀▀▀ █ ▀▄▄█',
  '▀     ▀▀▀ ▀   ▀▀▀   ▀▀▀ ▀ ▄▄▄▀',
];
const LOGO_WIDTH = getWidth(LOGO[0]!);

export function drawLogo(canvas: Canvas, y: number): void {
  const x = Math.max(0, Math.floor((canvas.width - LOGO_WIDTH) / 2));
  LOGO.forEach((row, index) => canvas.text(x, y + index, row, { fg: 'logo' }));
}

export type KeyHint = readonly [key: string, label: string];

const GAP = 3;

/** The shortcuts at the bottom, most important first. Those that do not fit are left out. */
export function drawKeys(canvas: Canvas, hints: readonly KeyHint[]): void {
  // A window this low has room only for the content.
  if (canvas.height < 11) return;
  canvas.fill(0, canvas.height - 2, canvas.width, 1, 'canvas');
  const shown: KeyHint[] = [];
  let width = -GAP;
  for (const hint of hints) {
    const next = width + GAP + getWidth(hint.join(' ').trim());
    if (next > canvas.width - 2) break;
    shown.push(hint);
    width = next;
  }
  let x = Math.max(0, Math.floor((canvas.width - width) / 2));
  for (const [key, label] of shown) {
    x = canvas.line(x, canvas.height - 2, [
      { text: key, fg: 'accent', bold: true },
      { text: label && ` ${label}`, fg: 'muted' },
    ]) + GAP;
  }
}

export type AccountStatus = 'checking' | 'signed-in' | 'signed-out';

export function drawHeader(canvas: Canvas, account: AccountStatus): void {
  const name = `Parsely ${version}`;
  canvas.text(2, 1, fitText(name, canvas.width - 4), { fg: 'muted' });
  if (account === 'checking') return;
  const status = account === 'signed-in' ? '\u25cf Signed in' : '\u25cb Not signed in';
  const x = canvas.width - 2 - getWidth(status);
  if (x > getWidth(name) + 4) {
    canvas.text(x, 1, status, account === 'signed-in' ? { fg: 'accent', bold: true } : { fg: 'muted' });
  }
}

/** Nothing to offer when the terminal's own colors are all there is. */
export function themeHint(mode: ThemeMode): KeyHint[] {
  return getColorDepth() === 'plain' ? [] : [['ctrl+t', mode === 'dark' ? 'light' : 'dark']];
}

/** A centered box for one message. Returns the row below it. */
export function drawMessage(canvas: Canvas, y: number, lines: string[]): number {
  const width = Math.min(canvas.width - 4, Math.max(...lines.map(getWidth)) + 6);
  canvas.panel(Math.floor((canvas.width - width) / 2), y, width, lines.length + 2, 'panel');
  lines.forEach((line, index) => canvas.center(y + 1 + index, fitText(line, width - 4), { bold: index === 0 }));
  return y + lines.length + 2;
}

/** A text field with its cursor. A line too long for it scrolls, so the cursor stays in view. */
export function drawField(
  canvas: Canvas,
  { x, y, width, line, placeholder, masked = false, button }: {
    x: number; y: number; width: number; line: Line; placeholder: string; masked?: boolean; button: string;
  },
): void {
  canvas.panel(x, y, width, 3, 'field');
  const chip = ` ${button} `;
  const chipX = x + width - getWidth(chip) - 1;
  canvas.text(chipX, y + 1, chip, { fg: 'onAction', bg: 'action', bold: true });

  const room = chipX - x - 4;
  if (room < 1) return;
  if (!line.before && !line.after) {
    canvas.text(x + 2, y + 1, ' ', { fg: 'onAction', bg: 'action' });
    canvas.text(x + 3, y + 1, fitText(placeholder, room), { fg: 'hint' });
    return;
  }

  const show = (text: string) => (masked ? graphemes(text).map(() => '\u2022') : graphemes(text));
  const before = show(line.before);
  while (getWidth(before.join('')) > room) before.shift();
  const [under = ' ', ...after] = show(line.after);
  const column = canvas.text(x + 2, y + 1, before.join(''));
  const next = canvas.text(column, y + 1, under, { fg: 'onAction', bg: 'action' });
  while (getWidth(after.join('')) > chipX - 1 - next) after.pop();
  canvas.text(next, y + 1, after.join(''));
}
