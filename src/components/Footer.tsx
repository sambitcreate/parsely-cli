import React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../theme.js';
import type { AppPhase } from '../utils/helpers.js';
import {
  FOOTER_COMPACT_BREAKPOINT,
  FOOTER_KEYBINDS,
  getFooterStatusCopy,
} from '../utils/terminal.js';

export type { AppPhase };

interface FooterProps {
  phase: AppPhase;
  width: number;
}

export function Footer({ phase, width }: FooterProps) {
  const hints = FOOTER_KEYBINDS[phase];
  const compact = width < FOOTER_COMPACT_BREAKPOINT;
  const statusCopy = getFooterStatusCopy(phase, compact);

  return (
    <Box
      flexDirection={compact ? 'column' : 'row'}
      justifyContent="space-between"
      borderStyle="round"
      borderColor={theme.colors.border}
      paddingX={1}
      paddingY={0}
      marginTop={1}
    >
      <Text color={theme.colors.muted}>
        {statusCopy}
      </Text>

      <Box marginTop={compact ? 1 : 0}>
        {hints.map((hint, index) => (
          <React.Fragment key={hint.key}>
            {index > 0 && <Text color={theme.colors.muted}> {theme.symbols.dot} </Text>}
            <Text>
              <Text color={theme.colors.primary} bold>
                {hint.key}
              </Text>
              <Text color={theme.colors.muted}> {hint.label}</Text>
            </Text>
          </React.Fragment>
        ))}
      </Box>
    </Box>
  );
}
