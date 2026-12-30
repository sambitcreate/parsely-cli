import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useLineEditor } from '../hooks/useLineEditor.js';
import { useScreenKeys } from '../hooks/useScreenKeys.js';
import type { ThemeMode } from '../theme.js';
import { Canvas } from '../ui/canvas.js';
import type { Line } from '../ui/line-editor.js';
import { drawField, drawHeader, drawKeys, themeHint } from '../ui/parts.js';
import { sanitizeTerminalText } from '../utils/helpers.js';
import { wrapText } from '../utils/text-layout.js';
import { Screen, ThemeModeContext } from './Screen.js';

interface SignInView {
  line: Line;
  checking: boolean;
  problem: string;
  /** The site to make a key on. */
  host: string;
}

export function drawSignIn(width: number, height: number, mode: ThemeMode, view: SignInView): Canvas {
  const canvas = new Canvas(width, height);
  drawHeader(canvas, 'signed-out');
  const panelWidth = Math.min(60, canvas.width - 4);
  const inner = panelWidth - 6;
  const help = wrapText(`Make a key in Settings on ${view.host}, then paste it.`, inner);
  const status = view.problem || (view.checking ? 'Checking the key\u2026' : '');
  const statusLines = status ? wrapText(status, inner) : [];
  const panelHeight = help.length + statusLines.length + 8;
  const x = Math.floor((canvas.width - panelWidth) / 2);
  const y = Math.max(2, Math.floor((canvas.height - panelHeight) / 2) - 1);

  canvas.panel(x, y, panelWidth, panelHeight, 'panel');
  canvas.text(x + 3, y + 1, 'Sign in to your cookbook', { bold: true });
  help.forEach((line, index) => canvas.text(x + 3, y + 3 + index, line, { fg: 'muted' }));
  const fieldY = y + 3 + help.length;
  drawField(canvas, {
    x: x + 2, y: fieldY, width: panelWidth - 4, line: view.line, placeholder: 'Your Parsely key', masked: true, button: '\u2192',
  });
  statusLines.forEach((line, index) => {
    canvas.text(x + 3, fieldY + 3 + index, line, { fg: view.problem ? 'error' : 'muted' });
  });

  drawKeys(canvas, [['enter', 'sign in'], ['esc', 'back'], ...themeHint(mode), ['ctrl+c', 'exit']]);
  return canvas;
}

export interface SignInScreenProps {
  width: number;
  height: number;
  /** A key pasted on the start screen, to use right away. */
  initialKey?: string;
  host: string;
  onSignIn: (apiKey: string) => Promise<void>;
  onBack: () => void;
}

export function SignInScreen({ width, height, initialKey, host, onSignIn, onBack }: SignInScreenProps) {
  const mode = useContext(ThemeModeContext);
  const editor = useLineEditor(initialKey);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState('');
  const busy = useRef(false);

  const { current } = editor;
  const submit = useCallback(() => {
    const apiKey = current().trim();
    if (!apiKey || busy.current) return;
    busy.current = true;
    setChecking(true);
    setProblem('');
    onSignIn(apiKey).catch((error: unknown) => {
      setProblem(error instanceof Error ? sanitizeTerminalText(error.message) : 'Could not sign in.');
    }).finally(() => {
      busy.current = false;
      setChecking(false);
    });
  }, [current, onSignIn]);

  const submitted = useRef(false);
  useEffect(() => {
    if (!initialKey || submitted.current) return;
    submitted.current = true;
    submit();
  }, [initialKey, submit]);

  useScreenKeys((input, key) => {
    if (key.escape) onBack();
    else if (key.return) submit();
    else if (!busy.current) editor.edit(input, key);
  });

  return <Screen canvas={drawSignIn(width, height, mode, { line: editor.line, checking, problem, host })} />;
}
