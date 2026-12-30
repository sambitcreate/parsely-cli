import React, { createContext, useContext } from 'react';
import { Box, Text } from 'ink';
import { getColorDepth, type ThemeMode } from '../theme.js';
import type { Canvas } from '../ui/canvas.js';

export const ThemeModeContext = createContext<ThemeMode>('light');

/** Prints a finished canvas, one line of text per row. */
export function Screen({ canvas }: { canvas: Canvas }) {
  const mode = useContext(ThemeModeContext);
  const depth = getColorDepth();

  return (
    // The rows are already the right width. Ink measures some characters differently and would cut
    // a row that looks too long to it, so give it room.
    <Box flexDirection="column" flexShrink={0} width={canvas.width * 2}>
      {canvas.toRuns(mode, depth).map((runs, row) => (
        <Text key={row} wrap="truncate">
          {runs.map(({ text, ...style }, index) => (
            <Text key={index} {...style}>{text}</Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}
