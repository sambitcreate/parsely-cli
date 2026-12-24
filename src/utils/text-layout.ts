// Terminals draw these two columns wide.
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Emoji_Presentation}\u3000-\u303f\uff01-\uff60]/u;

function getWidth(value: string): number {
  return Array.from(value).reduce((total, char) => total + (WIDE.test(char) ? 2 : 1), 0);
}

function chunkWord(word: string, width: number): string[] {
  const chunks: string[] = [];
  let chunk = '';
  let chunkWidth = 0;

  for (const char of word) {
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
