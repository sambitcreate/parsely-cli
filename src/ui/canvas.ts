import { resolveColor, toAnsi256, type ColorDepth, type Role, type ThemeMode } from '../theme.js';
import { getWidth, graphemes } from '../utils/text-layout.js';

interface Cell {
  /** Empty for the second column of a wide character. */
  char: string;
  fg: Role;
  bg: Role;
  bold: boolean;
}

export interface TextStyle {
  fg?: Role;
  /** Left out, the text keeps the background that is already there. */
  bg?: Role;
  bold?: boolean;
}

export interface Run {
  text: string;
  color?: string;
  backgroundColor?: string;
  bold: boolean;
  /** Swaps the colors, for terminals where nothing else can mark a filled area. */
  inverse: boolean;
}

/** A piece of a line, for `line`. */
export type Span = TextStyle & { text: string };

function isSurface(role: Role): boolean {
  return role === 'panel' || role === 'field';
}

/**
 * The screen as a grid. A terminal cell holds one character, one text color, and one background,
 * and Ink boxes have no background, so screens draw here and Ink prints the finished rows.
 */
export class Canvas {
  readonly width: number;
  readonly height: number;
  private readonly rows: Cell[][];

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this.rows = Array.from({ length: this.height }, () =>
      Array.from({ length: this.width }, (): Cell => ({ char: ' ', fg: 'ink', bg: 'canvas', bold: false })));
  }

  /** Writes on one row and returns the column after the text. What does not fit is left out. */
  text(x: number, y: number, value: string, { fg = 'ink', bg, bold = false }: TextStyle = {}): number {
    const row = this.rows[y];
    let column = x;
    for (const char of graphemes(value)) {
      const width = getWidth(char);
      if (width === 0) continue;
      const first = row?.[column];
      const last = row?.[column + width - 1];
      if (first && last) {
        // Covering half of a wide character removes all of it.
        if (first.char === '' && column > 0) row[column - 1]!.char = ' ';
        const after = row[column + width];
        if (after?.char === '') after.char = ' ';
        for (let offset = 0; offset < width; offset += 1) {
          const cell = row[column + offset]!;
          Object.assign(cell, { char: offset === 0 ? char : '', fg, bg: bg ?? cell.bg, bold });
        }
      }
      column += width;
    }
    return column;
  }

  line(x: number, y: number, spans: Span[]): number {
    return spans.reduce((column, span) => this.text(column, y, span.text, span), x);
  }

  center(y: number, value: string, style?: TextStyle): void {
    this.text(Math.max(0, Math.floor((this.width - getWidth(value)) / 2)), y, value, style);
  }

  fill(x: number, y: number, width: number, height: number, bg: Role): void {
    for (let row = y; row < y + height; row += 1) this.text(x, row, ' '.repeat(Math.max(0, width)), { bg });
  }

  /** A filled box. Its first and last rows are half as tall, which keeps a one-line box slim. */
  panel(x: number, y: number, width: number, height: number, role: Role): void {
    this.edge(x, y, width, role, 'top');
    this.fill(x, y + 1, width, height - 2, role);
    this.edge(x, y + height - 1, width, role, 'bottom');
  }

  edge(x: number, y: number, width: number, role: Role, side: 'top' | 'bottom'): void {
    this.text(x, y, (side === 'top' ? '\u2584' : '\u2580').repeat(Math.max(0, width)), { fg: role });
  }

  /** The finished rows, as stretches of text that share a style. */
  toRuns(mode: ThemeMode, depth: ColorDepth): Run[][] {
    const paint = (role: Role, position: number) => {
      const color = resolveColor(role, position, mode, depth);
      return color && depth === 'flat' ? `ansi256(${toAnsi256(color)})` : color;
    };
    const plain = depth === 'plain' || depth === 'none';
    return this.rows.map((row, y) => {
      const position = this.height > 1 ? y / (this.height - 1) : 0;
      const runs: Run[] = [];
      for (const { char, fg, bg, bold } of row) {
        // Without backgrounds, a box has no edges to draw.
        const text = plain && isSurface(fg) ? ' ' : char;
        const inverse = plain && (bg === 'action' || bg === 'add');
        const next: Run = {
          text,
          color: paint(inverse ? bg : fg, position),
          backgroundColor: plain ? undefined : paint(bg, position),
          bold,
          inverse,
        };
        const last = runs.at(-1);
        if (last && last.color === next.color && last.backgroundColor === next.backgroundColor
          && last.bold === bold && last.inverse === inverse) {
          last.text += next.text;
        } else {
          runs.push(next);
        }
      }
      return runs;
    });
  }

  /** The text alone, for tests. */
  toString(): string {
    return this.rows.map((row) => row.map(({ char, fg }) => (isSurface(fg) ? ' ' : char)).join('').trimEnd()).join('\n');
  }
}
