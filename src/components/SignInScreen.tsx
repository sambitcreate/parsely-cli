import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useLineEditor } from '../hooks/useLineEditor.js';
import { useScreenKeys } from '../hooks/useScreenKeys.js';
import type { ThemeMode } from '../theme.js';
import { Canvas } from '../ui/canvas.js';
import type { Line } from '../ui/line-editor.js';
import { drawField, drawHeader, drawKeys, themeHint, type AccountStatus } from '../ui/parts.js';
import { sanitizeTerminalText } from '../utils/helpers.js';
import { fitLines, wrapText } from '../utils/text-layout.js';
import { Screen, ThemeModeContext } from './Screen.js';

interface SignInView {
  account: AccountStatus;
  title?: string;
  line: Line;
  /** What is going on. */
  status?: string;
  problem?: string;
  /** Where to make a key. */
  keysPage: string;
}

export function drawSignIn(width: number, height: number, mode: ThemeMode, view: SignInView): Canvas {
  const canvas = new Canvas(width, height);
  drawHeader(canvas, view.account);
  const panelWidth = Math.min(60, canvas.width - 4);
  const inner = panelWidth - 6;
  const status = view.problem || view.status;
  const allStatusLines = status ? wrapText(status, inner) : [];
  // The rows between the header and the shortcuts, which the lowest windows do not show.
  const room = canvas.height - (canvas.height < 11 ? 2 : 4);
  const address = wrapText(view.keysPage, inner);
  const help = [
    [...wrapText('Press enter to open the API keys page in your browser. Make a key with Full access, then paste it here.', inner), ...address],
    address,
  ].find((lines) => lines.length + allStatusLines.length + 8 <= room) ?? [];
  // The title, the field, and what is wrong with the key matter most.
  const statusLines = help.length > 0 ? allStatusLines : fitLines(allStatusLines, Math.max(1, room - 5), inner);
  const helpHeight = help.length > 0 ? help.length + 1 : 0;
  const panelHeight = Math.min(Math.max(6, room), helpHeight + statusLines.length + (help.length > 0 ? 7 : 6));
  const x = Math.floor((canvas.width - panelWidth) / 2);
  const y = Math.max(2, Math.min(room + 2 - panelHeight, Math.floor((canvas.height - panelHeight) / 2) - 1));

  canvas.panel(x, y, panelWidth, panelHeight, 'panel');
  canvas.text(x + 3, y + 1, view.title ?? 'Sign in to your cookbook', { bold: true });
  help.forEach((line, index) => canvas.text(x + 3, y + 3 + index, line, { fg: 'muted' }));
  const fieldY = y + 2 + helpHeight;
  drawField(canvas, {
    x: x + 2, y: fieldY, width: panelWidth - 4, line: view.line, placeholder: 'Your Parsely key', masked: true, button: '\u2192',
  });
  statusLines.forEach((line, index) => {
    canvas.text(x + 3, fieldY + 3 + index, line, { fg: view.problem ? 'error' : 'muted' });
  });

  const isEmpty = !view.line.before && !view.line.after;
  drawKeys(canvas, [['enter', isEmpty ? 'open page' : 'sign in'], ['esc', 'back'], ['ctrl+c', 'exit'], ...themeHint(mode)]);
  return canvas;
}

export interface SignInScreenProps {
  account: AccountStatus;
  width: number;
  height: number;
  title?: string;
  /** A key pasted on the start screen, to use right away. */
  initialKey?: string;
  keysPage: string;
  /** Opens a web page. False when that is not possible here. */
  openPage: (url: string) => Promise<boolean>;
  onSignIn: (apiKey: string) => Promise<void>;
  onBack: () => void;
}

export function SignInScreen({ account, width, height, title, initialKey, keysPage, openPage, onSignIn, onBack }: SignInScreenProps) {
  const mode = useContext(ThemeModeContext);
  const editor = useLineEditor(initialKey);
  const [status, setStatus] = useState('');
  const [problem, setProblem] = useState('');
  const busy = useRef<'opening' | 'checking'>();

  const { current } = editor;
  const submit = useCallback(async () => {
    // A key has no white space, but gets some when it was wrapped.
    const apiKey = current().replace(/\s+/g, '');
    const task = apiKey ? 'checking' : 'opening';
    if (busy.current === 'checking' || busy.current === task) return;
    busy.current = task;
    const finish = (nextStatus: string, nextProblem = '') => {
      // A key can be pasted while the browser still opens.
      if (busy.current !== task) return;
      busy.current = undefined;
      setStatus(nextStatus);
      setProblem(nextProblem);
    };
    setProblem('');
    setStatus(apiKey ? 'Checking the key\u2026' : 'Opening your browser\u2026');
    try {
      if (apiKey) {
        await onSignIn(apiKey);
        finish('');
      } else if (await openPage(keysPage)) {
        finish('The page is open in your browser.');
      } else {
        finish('', 'Your browser could not be opened. Go to the address above.');
      }
    } catch (error) {
      finish('', error instanceof Error ? sanitizeTerminalText(error.message) : 'Could not sign in.');
    }
  }, [current, keysPage, onSignIn, openPage]);

  const submitted = useRef(false);
  useEffect(() => {
    if (!initialKey || submitted.current) return;
    submitted.current = true;
    void submit();
  }, [initialKey, submit]);

  useScreenKeys((input, key) => {
    if (key.escape) onBack();
    else if (key.return) void submit();
    else if (busy.current !== 'checking') editor.edit(input, key);
  });

  return <Screen canvas={drawSignIn(width, height, mode, { account, title, line: editor.line, status, problem, keysPage })} />;
}
