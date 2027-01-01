import React, { useContext } from 'react';
import { useScreenKeys } from '../hooks/useScreenKeys.js';
import type { ThemeMode } from '../theme.js';
import { Canvas } from '../ui/canvas.js';
import { drawHeader, drawKeys, themeHint, type AccountStatus, type KeyHint } from '../ui/parts.js';
import { fitText, wrapText } from '../utils/text-layout.js';
import { Screen, ThemeModeContext } from './Screen.js';

export function drawError(
  width: number, height: number, mode: ThemeMode,
  view: { account: AccountStatus; message: string; tips: readonly string[]; canRetry?: boolean },
): Canvas {
  const canvas = new Canvas(width, height);
  drawHeader(canvas, view.account);
  const panelWidth = Math.min(72, canvas.width - 4);
  const inner = panelWidth - 6;
  const all = [
    { text: 'Could not get this recipe', fg: 'error' as const, bold: true },
    ...wrapText(view.message, inner).map((text) => ({ text })),
    ...(view.tips.length > 0 ? [{ text: '' }] : []),
    ...view.tips.flatMap((tip) => wrapText(tip, inner, '\u2022 ', '  ')).map((text) => ({ text, fg: 'muted' as const })),
  ];
  const room = Math.max(1, canvas.height - 7);
  const lines = all.slice(0, room);
  if (all.length > room) lines.push({ text: fitText(`${lines.pop()!.text}\u2026`, inner) });
  const x = Math.floor((canvas.width - panelWidth) / 2);
  const y = Math.max(2, Math.floor((canvas.height - 3 - lines.length - 2) / 2));

  canvas.panel(x, y, panelWidth, lines.length + 2, 'panel');
  lines.forEach(({ text, ...style }, index) => canvas.text(x + 3, y + 1 + index, text, style));
  drawKeys(canvas, [
    ...(view.canRetry ? [['enter', 'try again'] as KeyHint] : []), ['esc', 'back'], ['ctrl+c', 'exit'], ...themeHint(mode),
  ]);
  return canvas;
}

export function ErrorScreen({ width, height, account, message, tips, onRetry, onBack }: {
  width: number; height: number; account: AccountStatus; message: string; tips: readonly string[];
  /** Left out when trying again cannot help. */
  onRetry?: () => void; onBack: () => void;
}) {
  const mode = useContext(ThemeModeContext);
  useScreenKeys((_input, key) => {
    if (key.return) onRetry?.();
    else if (key.escape) onBack();
  });
  return <Screen canvas={drawError(width, height, mode, { account, message, tips, canRetry: Boolean(onRetry) })} />;
}
