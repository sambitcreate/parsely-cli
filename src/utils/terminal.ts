const SYNC_OUTPUT_START = '\u001B[?2026h';
const SYNC_OUTPUT_END = '\u001B[?2026l';
const OSC = '\u001B]';
const ST = '\u001B\\';

export type EnvMap = Record<string, string | undefined>;

const SYNCHRONIZED_OUTPUT_TERM_PROGRAMS = new Set([
  'ghostty',
  'WezTerm',
]);

const SYNCHRONIZED_OUTPUT_TERMS = [
  'xterm-kitty',
  'xterm-ghostty',
];

const DISPLAY_PALETTE_TERM_PROGRAMS = new Set([
  'ghostty',
  'Apple_Terminal',
  'iTerm.app',
  'WezTerm',
  'WarpTerminal',
]);

const DISPLAY_PALETTE_TERMS = [
  'alacritty',
  'foot',
  'foot-extra',
  'xterm-ghostty',
  'xterm-kitty',
];

function getTerm(env: EnvMap): string {
  return env['TERM']?.toLowerCase() ?? '';
}

function isMultiplexer(env: EnvMap): boolean {
  const term = getTerm(env);
  return Boolean(env['TMUX'] || env['STY'] || term.startsWith('screen') || term.startsWith('tmux'));
}

function isPaletteBlocked(env: EnvMap): boolean {
  const term = getTerm(env);
  return term === 'dumb' || term === 'linux' || env['TERM_PROGRAM'] === 'vscode' || env['TERMINAL_EMULATOR'] === 'JetBrains-JediTerm' || isMultiplexer(env);
}

export function getRenderableHeight(rows: number): number {
  if (!Number.isFinite(rows) || rows <= 1) {
    return 1;
  }

  return Math.floor(rows) - 1;
}

export function shouldUseSynchronizedOutput(env: EnvMap = process.env): boolean {
  if (env['PARSELY_SYNC_OUTPUT'] === '0') {
    return false;
  }

  if (env['PARSELY_SYNC_OUTPUT'] === '1') {
    return true;
  }

  if (isMultiplexer(env)) {
    return false;
  }

  const termProgram = env['TERM_PROGRAM'] ?? '';
  if (SYNCHRONIZED_OUTPUT_TERM_PROGRAMS.has(termProgram)) {
    return true;
  }

  const term = getTerm(env);
  return SYNCHRONIZED_OUTPUT_TERMS.some((candidate) => term.startsWith(candidate));
}

export function shouldUseDisplayPalette(env: EnvMap = process.env): boolean {
  if (env['NO_COLOR']) {
    return false;
  }

  if (env['PARSELY_DISPLAY_PALETTE'] === '0') {
    return false;
  }

  if (env['PARSELY_DISPLAY_PALETTE'] === '1') {
    return true;
  }

  if (isPaletteBlocked(env)) {
    return false;
  }

  const termProgram = env['TERM_PROGRAM'] ?? '';
  if (DISPLAY_PALETTE_TERM_PROGRAMS.has(termProgram)) {
    return true;
  }

  const term = getTerm(env);
  return DISPLAY_PALETTE_TERMS.some((candidate) => term.startsWith(candidate));
}

export function setDefaultTerminalBackground(color: string): string {
  return `${OSC}11;${color}${ST}`;
}

export function resetDefaultTerminalBackground(): string {
  return `${OSC}111${ST}`;
}

function wrapChunk(chunk: Uint8Array | string): Uint8Array | string {
  if (typeof chunk === 'string') {
    return `${SYNC_OUTPUT_START}${chunk}${SYNC_OUTPUT_END}`;
  }

  return Buffer.concat([
    Buffer.from(SYNC_OUTPUT_START),
    Buffer.from(chunk),
    Buffer.from(SYNC_OUTPUT_END),
  ]);
}

export function createSynchronizedWriteProxy<T extends NodeJS.WriteStream>(stdout: T): T {
  const originalWrite = stdout.write.bind(stdout);

  return new Proxy(stdout, {
    get(target, prop) {
      if (prop !== 'write') {
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }

      return (
        chunk: Uint8Array | string,
        encoding?: BufferEncoding | ((error?: Error | null) => void),
        callback?: (error?: Error | null) => void,
      ) => {
        const wrappedChunk = wrapChunk(chunk);

        if (typeof encoding === 'function') {
          return originalWrite(wrappedChunk, encoding);
        }

        if (encoding) {
          return originalWrite(wrappedChunk, encoding, callback);
        }

        return originalWrite(wrappedChunk, callback);
      };
    },
  });
}

// An escape sequence, a control key, or text. Line breaks and tabs stay in the text, because it may be pasted.
const KEYS = /\u001B{1,2}(?:\[\[?[\d;]*[A-Za-z~^$]|O[A-Za-z])|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]|[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g;

function splitKeys(chunk: string): string[] {
  // Alt sends Escape in front of the letter.
  return /^\u001B[^\u001B]$/.test(chunk) ? [chunk] : chunk.match(KEYS) ?? [];
}

/** Ink takes everything that arrives together for one key. A mouse wheel or a held key sends several at once. */
export function createKeyReader<T extends NodeJS.ReadStream>(stdin: T): T {
  const waiting: string[] = [];

  return new Proxy(stdin, {
    get(target, prop) {
      if (prop === 'read') {
        return () => {
          if (waiting.length === 0) waiting.push(...splitKeys(String(target.read() ?? '')));
          return waiting.shift() ?? null;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// What Ink writes before a frame: it erases the last one, or the whole terminal when it does not fit.
const FRAME_START = /^(?:(?:\u001B\[2K(?:\u001B\[1A)?)+\u001B\[G|\u001B\[2J\u001B\[3J\u001B\[H)/;

/**
 * Ink erases the whole screen before it draws a frame, which flickers now that every cell has a
 * background. This draws over the last frame instead.
 * It never writes past the last row, so Ink does not need a spare one and is told there is one more.
 */
export function createFrameWriter<T extends NodeJS.WriteStream>(stdout: T): T {
  let shown: string[] = [];
  let size = '';

  const draw = (frame: string): string => {
    const currentSize = `${stdout.columns}x${stdout.rows}`;
    let output = '';
    if (currentSize !== size) {
      size = currentSize;
      shown = [];
      output = '\u001B[2J';
    }
    const rows = frame.replace(/\n$/, '').split('\n').slice(0, stdout.rows);
    for (let row = 0; row < Math.max(rows.length, shown.length); row += 1) {
      const line = rows[row] ?? '';
      // Rows that did not change are written again, in case a warning on stderr or a resize moved them.
      // Only the others are cleared first, which would otherwise flicker.
      output += `\u001B[${row + 1};1H${line === shown[row] ? '' : '\u001B[K'}${line}`;
    }
    shown = rows;
    return output;
  };

  return new Proxy(stdout, {
    get(target, prop) {
      if (prop === 'rows') return target.rows + 1;
      const value = Reflect.get(target, prop, target);
      if (prop !== 'write') return typeof value === 'function' ? value.bind(target) : value;

      return (chunk: Uint8Array | string, ...rest: []) => {
        if (typeof chunk !== 'string') return target.write(chunk, ...rest);
        const frame = chunk.replace(FRAME_START, '');
        const isFrame = frame.endsWith('\n') || (frame !== chunk && frame !== '');
        return target.write(isFrame ? draw(frame) : frame, ...rest);
      };
    },
  });
}
