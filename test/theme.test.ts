import test from 'node:test';
import assert from 'node:assert/strict';
import { ANSI_256, getColorDepth, resolveColor, toAnsi256, resolveInitialThemeMode, toggleThemeMode, type Role } from '../src/theme.js';

test('resolveInitialThemeMode honors explicit theme overrides', () => {
  assert.equal(resolveInitialThemeMode({ PARSELY_THEME: 'dark' } as NodeJS.ProcessEnv), 'dark');
  assert.equal(resolveInitialThemeMode({ PARSELY_THEME: 'light' } as NodeJS.ProcessEnv), 'light');
});

test('resolveInitialThemeMode infers terminal darkness from COLORFGBG', () => {
  assert.equal(resolveInitialThemeMode({ COLORFGBG: '15;0' } as NodeJS.ProcessEnv), 'dark');
  assert.equal(resolveInitialThemeMode({ COLORFGBG: '0;15' } as NodeJS.ProcessEnv), 'light');
});

test('toggleThemeMode switches between light and dark', () => {
  assert.equal(toggleThemeMode('light'), 'dark');
  assert.equal(toggleThemeMode('dark'), 'light');
});

function luminance(color: string): number {
  const [red, green, blue] = [1, 3, 5].map((index) => {
    const value = Number.parseInt(color.slice(index, index + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test('text is readable on every surface it is used on, on every row', () => {
  const pairs: Array<[text: Role, surfaces: Role[]]> = [
    ['ink', ['canvas', 'panel', 'field']],
    ['muted', ['canvas', 'panel']],
    ['hint', ['panel', 'field']],
    ['accent', ['canvas', 'panel']],
    ['error', ['canvas', 'panel']],
    ['onAction', ['action']],
    ['onAdd', ['add']],
  ];
  for (const mode of ['light', 'dark'] as const) {
    for (const depth of ['fade', 'flat'] as const) {
      for (const [text, surfaces] of pairs) {
        for (const surface of surfaces) {
          for (const row of [0, 0.5, 1]) {
            const [dark, light] = [text, surface]
              .map((role) => resolveColor(role, row, mode, depth)!)
              // Terminals with 256 colors show the nearest one they have.
              .map((color) => luminance(depth === 'fade' ? color : ANSI_256[toAnsi256(color) - 16]!.color)).sort((a, b) => a - b) as [number, number];
            const contrast = (light + 0.05) / (dark + 0.05);
            assert.ok(contrast >= 4.5, `${text} on ${surface}, ${mode} ${depth}, row ${row}: ${contrast.toFixed(2)}`);
          }
        }
      }
    }
  }
});

test('toAnsi256 picks the closest of the 256 colors', () => {
  assert.equal(toAnsi256('#008700'), 28);
  assert.equal(toAnsi256('#d7ffd7'), 194);
  assert.equal(toAnsi256('#ffffff'), 231);
  assert.equal(toAnsi256('#121212'), 233);
});

test('with NO_COLOR no part of the screen has a color', () => {
  const depth = getColorDepth(3, { NO_COLOR: '1' });
  for (const role of ['canvas', 'panel', 'field', 'action', 'add', 'ink', 'muted', 'accent', 'error', 'heart', 'logo'] as const) {
    assert.equal(resolveColor(role, 0.5, 'dark', depth), undefined, role);
  }
  assert.equal(getColorDepth(3, { NO_COLOR: '' }), 'fade');
});
