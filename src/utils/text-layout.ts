import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The characters of `value` as a reader sees them, so an emoji or accent is never cut in half. */
export function graphemes(value: string): string[] {
  return Array.from(segmenter.segment(value), ({ segment }) => segment);
}

// Emoji that are plain text unless asked otherwise, such as \u2665 and \u00ae. Terminals give them one column.
const TEXT_EMOJI = /^(?!\p{Emoji_Presentation})\p{Emoji}\ufe0e?$/u;

/** Columns a terminal needs for `value`. */
export function getWidth(value: string): number {
  return graphemes(value).reduce((total, char) => total + (TEXT_EMOJI.test(char) ? 1 : stringWidth(char)), 0);
}

/** `value` on one line of at most `width` columns, with an ellipsis when it had to be cut. */
export function fitText(value: string, width: number): string {
  const line = value.replace(/\s+/g, ' ').trim();
  if (getWidth(line) <= width) return line;
  if (width < 1) return '';
  let fitted = '';
  for (const char of graphemes(line)) {
    if (getWidth(fitted + char) > width - 1) break;
    fitted += char;
  }
  return `${fitted.trimEnd()}\u2026`;
}

function chunkWord(word: string, width: number): string[] {
  const chunks: string[] = [];
  let chunk = '';
  let chunkWidth = 0;

  for (const char of graphemes(word)) {
    const charWidth = getWidth(char);
    if (chunk && chunkWidth + charWidth > width) {
      chunks.push(chunk);
      chunk = '';
      chunkWidth = 0;
    }
    chunk += char;
    chunkWidth += charWidth;
  }

  if (chunk) {
    chunks.push(chunk);
  }

  return chunks;
}

export function wrapText(
  text: string,
  width: number,
  initialIndent = '',
  continuationIndent = initialIndent,
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return [initialIndent.trimEnd()];
  }

  const words = normalized.split(' ');
  const lines: string[] = [];
  let prefix = initialIndent;
  let current = '';

  const flush = () => {
    lines.push(`${prefix}${current}`.trimEnd());
    prefix = continuationIndent;
    current = '';
  };

  for (const word of words) {
    const available = Math.max(1, width - getWidth(prefix));

    if (getWidth(word) > available) {
      if (current) {
        flush();
      }

      const chunks = chunkWord(word, available);
      chunks.forEach((chunk, index) => {
        lines.push(`${prefix}${chunk}`.trimEnd());
        if (index < chunks.length - 1) {
          prefix = continuationIndent;
        }
      });
      prefix = continuationIndent;
      current = '';
      continue;
    }

    const candidate = current ? `${current} ${word}` : word;
    if (getWidth(prefix) + getWidth(candidate) <= width) {
      current = candidate;
      continue;
    }

    flush();
    current = word;
  }

  if (current || lines.length === 0) {
    lines.push(`${prefix}${current}`.trimEnd());
  }

  return lines;
}
