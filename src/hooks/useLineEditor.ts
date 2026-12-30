import { useCallback, useRef, useState } from 'react';
import type { Key } from 'ink';
import { editLine, EMPTY_LINE, type Line } from '../ui/line-editor.js';

/** One line of typed text. Keys can arrive faster than React renders, so `current` is always up to date. */
export function useLineEditor(initialText = '') {
  const [line, setLine] = useState<Line>({ ...EMPTY_LINE, before: initialText });
  const latest = useRef(line);

  const update = useCallback((next: Line) => {
    latest.current = next;
    setLine(next);
  }, []);

  return {
    line,
    text: line.before + line.after,
    current: useCallback(() => latest.current.before + latest.current.after, []),
    edit: useCallback((input: string, key: Partial<Key>) => update(editLine(latest.current, input, key)), [update]),
    clear: useCallback(() => update(EMPTY_LINE), [update]),
  };
}
