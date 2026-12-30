import type { Key } from 'ink';
import { sanitizeSingleLineInput, sanitizeTerminalText } from '../utils/helpers.js';
import { graphemes } from '../utils/text-layout.js';

/** One line of text, split at the cursor. */
export interface Line {
  before: string;
  after: string;
}

export const EMPTY_LINE: Line = { before: '', after: '' };

/** The line after a key press, or the same line when the key does not edit it. */
export function editLine(line: Line, input: string, key: Partial<Key>): Line {
  const { before, after } = line;
  if (key.leftArrow) {
    const last = graphemes(before).at(-1) ?? '';
    return last ? { before: before.slice(0, -last.length), after: last + after } : line;
  }
  if (key.rightArrow) {
    const [first = ''] = graphemes(after);
    return first ? { before: before + first, after: after.slice(first.length) } : line;
  }
  // Most terminals send the Backspace key as what Ink calls delete.
  if (key.backspace || key.delete) {
    const last = graphemes(before).at(-1) ?? '';
    return last ? { before: before.slice(0, -last.length), after } : line;
  }
  if (key.ctrl) {
    switch (input) {
      case 'a': return { before: '', after: before + after };
      case 'e': return { before: before + after, after: '' };
      case 'u': return { before: '', after };
      case 'w': return { before: before.replace(/\S*\s*$/, ''), after };
      default: return line;
    }
  }
  if (key.meta || key.escape || key.return || key.tab || key.upArrow || key.downArrow) return line;
  const text = sanitizeTerminalText(sanitizeSingleLineInput(input)).replace(/\t/g, ' ');
  return text ? { before: before + text, after } : line;
}
