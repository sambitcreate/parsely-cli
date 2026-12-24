import React from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import type { ScrapeStatus } from '../services/scraper.js';
import { theme } from '../theme.js';
import { sanitizeTerminalText } from '../utils/helpers.js';

interface LoadingScreenProps {
  status?: ScrapeStatus | null;
}

export function getLoadingCopy(status?: ScrapeStatus | null): string {
  switch (status?.phase) {
    case 'cloud':
      return 'Parsing with Parsely cloud...';
    case 'parsing':
      return 'Preparing recipe...';
    case 'ai':
      return 'Recovering recipe...';
    case 'error':
      return 'Recipe failed to load.';
    default:
      return 'Loading recipe...';
  }
}

export function getLoadingDetail(status?: ScrapeStatus | null): string {
  return sanitizeTerminalText(status?.message ?? '').trim();
}

export function LoadingScreen({ status }: LoadingScreenProps) {
  return (
    <Box width="100%" height="100%" justifyContent="center" alignItems="center">
      <Box flexDirection="column" alignItems="center">
        <Text color={theme.colors.recipeText}>
          <Spinner type="dots" />
        </Text>
        <Box marginTop={1}>
          <Text color={theme.colors.recipeText} bold>
            {getLoadingCopy(status)}
          </Text>
        </Box>
        {getLoadingDetail(status) && (
          <Box marginTop={1}>
            <Text color={theme.colors.recipeMuted}>
              {getLoadingDetail(status)}
            </Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}
