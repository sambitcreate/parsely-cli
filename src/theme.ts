import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import chalk from 'chalk';

const execFileAsync = promisify(execFile);

export type ThemeMode = 'light' | 'dark';

/**
 * What a cell can be painted with. The canvas fades from top to bottom, and panels let some of it
 * through, so their colors depend on the row.
 */
export type Role =
  | 'canvas' | 'panel' | 'field' | 'action' | 'add'
  | 'ink' | 'muted' | 'hint' | 'accent' | 'onAction' | 'onAdd' | 'heart' | 'error' | 'logo';

type FixedRole = Exclude<Role, 'canvas' | 'panel' | 'field'>;

interface Palette {
  fixed: Record<FixedRole, string>;
  /** Surfaces for terminals with 16 million colors. `panel` and `field` say how much of `glass` covers the canvas. */
  fade: { top: string; bottom: string; glass: string; panel: number; field: number };
  /** Surfaces for terminals with 256 colors, where a fade would show as bands. */
  flat: { canvas: string; panel: string; field: string };
}

// Colors of the Parsely web app.
const palettes: Record<ThemeMode, Palette> = {
  light: {
    fixed: {
      action: '#007a32', add: '#fff64f',
      ink: '#2b2b2b', muted: '#4a4f4c', hint: '#5f6361', accent: '#005c26',
      onAction: '#ffffff', onAdd: '#4a4300', heart: '#c4332b', error: '#9c1c16', logo: '#009c3f',
    },
    fade: { top: '#e6f5ec', bottom: '#94d5af', glass: '#ffffff', panel: 0.72, field: 0.92 },
    flat: { canvas: '#d7ffd7', panel: '#ffffff', field: '#ffffff' },
  },
  dark: {
    fixed: {
      action: '#3ccf74', add: '#e9e04a',
      ink: '#edf2ee', muted: '#a5aea8', hint: '#99a29c', accent: '#3ccf74',
      onAction: '#06260f', onAdd: '#2b2700', heart: '#ff7a70', error: '#ff7a70', logo: '#00a846',
    },
    fade: { top: '#111915', bottom: '#0c2a1a', glass: '#1f2823', panel: 0.86, field: 1 },
    flat: { canvas: '#121212', panel: '#262626', field: '#303030' },
  },
};

/** 256 colors have no exact match for these, and the nearest one is hard to read. */
const flatFixed: Record<ThemeMode, Partial<Record<FixedRole, string>>> = {
  light: { action: '#008700', accent: '#005f00', muted: '#4e4e4e', hint: '#626262', onAdd: '#5f5f00', heart: '#d70000', error: '#af0000' },
  dark: { action: '#5fd787', accent: '#5fd787', muted: '#a8a8a8', hint: '#9e9e9e', onAction: '#000000', onAdd: '#262626' },
};

/** Names from the terminal's own 16 colors. The background stays the terminal's. */
const plain: Partial<Record<Role, string>> = {
  action: 'green', accent: 'green', logo: 'green', add: 'yellow', onAdd: 'yellow', heart: 'red', error: 'red',
};

/** How much color the terminal can show. `plain` paints no backgrounds, and `none` only has bold and reverse video. */
export type ColorDepth = 'fade' | 'flat' | 'plain' | 'none';

export function getColorDepth(level: number = chalk.level, env: NodeJS.ProcessEnv = process.env): ColorDepth {
  if (env['NO_COLOR']) return 'none';
  return level >= 3 ? 'fade' : level === 2 ? 'flat' : 'plain';
}

/** False when the terminal cannot even show reverse video. */
export function hasTextStyles(): boolean {
  return chalk.level > 0;
}

function mix(from: string, to: string, amount: number): string {
  const channel = (color: string, index: number) => Number.parseInt(color.slice(1 + index * 2, 3 + index * 2), 16);
  return `#${[0, 1, 2].map((index) => {
    const start = channel(from, index);
    return Math.round(start + (channel(to, index) - start) * amount).toString(16).padStart(2, '0');
  }).join('')}`;
}

const CUBE = [0, 95, 135, 175, 215, 255];

/** The fixed part of the 256 colors: a cube of 216 from index 16, then 24 grays. */
export const ANSI_256: ReadonlyArray<{ index: number; color: string }> = Array.from({ length: 240 }, (_, position) => {
  const channels = position < 216
    ? [Math.floor(position / 36), Math.floor(position / 6) % 6, position % 6].map((level) => CUBE[level]!)
    : Array<number>(3).fill(8 + (position - 216) * 10);
  return { index: position + 16, color: `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}` };
});

function distance(a: string, b: string): number {
  return [1, 3, 5].reduce((sum, start) =>
    sum + (Number.parseInt(a.slice(start, start + 2), 16) - Number.parseInt(b.slice(start, start + 2), 16)) ** 2, 0);
}

const nearest = new Map<string, number>();

/** The closest of the 256 colors. Chalk picks one as if the cube had even steps, which turns dark greens bright. */
export function toAnsi256(color: string): number {
  let index = nearest.get(color);
  if (index === undefined) {
    index = ANSI_256.reduce((best, next) => (distance(next.color, color) < distance(best.color, color) ? next : best)).index;
    nearest.set(color, index);
  }
  return index;
}

/** The color of `role` on the row that is `position` (0 to 1) of the way down the screen. */
export function resolveColor(role: Role, position: number, mode: ThemeMode, depth: ColorDepth): string | undefined {
  if (depth === 'none') return undefined;
  if (depth === 'plain') return plain[role];
  const { fixed, fade, flat } = palettes[mode];
  if (role === 'canvas' || role === 'panel' || role === 'field') {
    if (depth === 'flat') return flat[role];
    const canvas = mix(fade.top, fade.bottom, position);
    return role === 'canvas' ? canvas : mix(canvas, fade.glass, fade[role]);
  }
  return (depth === 'flat' && flatFixed[mode][role]) || fixed[role];
}

function inferThemeModeFromColorEnv(env: NodeJS.ProcessEnv): ThemeMode | null {
  const colorfgbg = env['COLORFGBG'];
  if (!colorfgbg) {
    return null;
  }

  const backgroundCode = Number.parseInt(colorfgbg.split(';').at(-1) ?? '', 10);
  if (!Number.isFinite(backgroundCode)) {
    return null;
  }

  return backgroundCode <= 6 || backgroundCode === 8 ? 'dark' : 'light';
}

export function resolveInitialThemeMode(env: NodeJS.ProcessEnv = process.env): ThemeMode {
  const override = env['PARSELY_THEME'];
  if (override === 'light' || override === 'dark') {
    return override;
  }

  return inferThemeModeFromColorEnv(env) ?? 'light';
}

export async function detectPreferredThemeMode(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ThemeMode> {
  const initial = resolveInitialThemeMode(env);

  if (env['PARSELY_THEME'] === 'light' || env['PARSELY_THEME'] === 'dark' || env['COLORFGBG']) {
    return initial;
  }

  if (process.platform !== 'darwin') {
    return initial;
  }

  try {
    const { stdout } = await execFileAsync('defaults', ['read', '-g', 'AppleInterfaceStyle']);
    return stdout.trim() === 'Dark' ? 'dark' : 'light';
  } catch {
    return initial;
  }
}

export function toggleThemeMode(mode: ThemeMode): ThemeMode {
  return mode === 'dark' ? 'light' : 'dark';
}
