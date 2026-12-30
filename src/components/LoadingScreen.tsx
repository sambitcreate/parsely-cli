import React, { useContext, useEffect, useState } from 'react';
import { useScreenKeys } from '../hooks/useScreenKeys.js';
import type { ScrapeStatus } from '../services/scraper.js';
import type { ThemeMode } from '../theme.js';
import { Canvas } from '../ui/canvas.js';
import { drawHeader, drawKeys, drawMessage, themeHint, type AccountStatus } from '../ui/parts.js';
import { sanitizeTerminalText } from '../utils/helpers.js';
import { fitText } from '../utils/text-layout.js';
import { Screen, ThemeModeContext } from './Screen.js';

const FRAMES = [...'\u280b\u2819\u2839\u2838\u283c\u2834\u2826\u2827\u2807\u280f'];
const FRAME_MS = 80;

/** `detail` is the current step, in the words of the scraper or the server. */
export function drawLoading(
  width: number, height: number, mode: ThemeMode,
  view: { account: AccountStatus; title: string; detail?: string; frame?: number },
): Canvas {
  const canvas = new Canvas(width, height);
  drawHeader(canvas, view.account);
  const y = Math.max(2, Math.floor(canvas.height / 2) - 3);
  const spinner = FRAMES[(view.frame ?? 0) % FRAMES.length]!;
  const below = drawMessage(canvas, y, [`${spinner} ${view.title}`]);
  const detail = sanitizeTerminalText(view.detail ?? '');
  canvas.center(below + 1, fitText(detail, canvas.width - 4), { fg: 'muted' });
  drawKeys(canvas, [['esc', 'back'], ...themeHint(mode), ['ctrl+c', 'exit']]);
  return canvas;
}

export function LoadingScreen({ width, height, account, title, status, onBack }: {
  width: number; height: number; account: AccountStatus; title: string; status?: ScrapeStatus | null; onBack: () => void;
}) {
  const mode = useContext(ThemeModeContext);
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setFrame((current) => current + 1), FRAME_MS);
    return () => clearInterval(timer);
  }, []);

  useScreenKeys((_input, key) => {
    if (key.escape) onBack();
  });

  return <Screen canvas={drawLoading(width, height, mode, { account, title, detail: status?.message, frame })} />;
}
