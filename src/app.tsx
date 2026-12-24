import React, { useState, useCallback, useEffect, useRef } from 'react';
import { Box, useApp, useInput } from 'ink';
import { Banner } from './components/Banner.js';
import { URLInput } from './components/URLInput.js';
import { RecipeCard, type RecipeActionNotice } from './components/RecipeCard.js';
import { Footer, type AppPhase } from './components/Footer.js';
import { ErrorDisplay } from './components/ErrorDisplay.js';
import { Panel } from './components/Panel.js';
import { PhaseRail } from './components/PhaseRail.js';
import type { Recipe, ScrapeStatus } from './services/scraper.js';
import {
  resolveAndParseRecipe,
  saveDisplayedRecipe,
  type ParsePipelineResult,
} from './services/recipe-pipeline.js';
import {
  copyToClipboard,
  exportRecipeMarkdown,
  formatRecipeMarkdown,
} from './services/recipe-format.js';
import { useTerminalViewport } from './hooks/useTerminalViewport.js';
import { detectPreferredThemeMode, resolveInitialThemeMode, setActiveTheme, theme, toggleThemeMode, type ThemeMode } from './theme.js';
import { useDisplayPalette } from './hooks/useDisplayPalette.js';
import { sanitizeTerminalText } from './utils/helpers.js';
import {
  isCtrlShortcut,
  isDisplayCopyShortcut,
  isDisplayExportShortcut,
  isDisplayQuitShortcut,
  isDisplaySaveShortcut,
  isThemeToggleShortcut,
} from './utils/shortcuts.js';
import { getRenderableHeight } from './utils/terminal.js';
import { LandingScreen } from './components/LandingScreen.js';
import { LoadingScreen } from './components/LoadingScreen.js';

export interface AppProps {
  initialUrl?: string;
  initialRecipe?: Recipe;
  apiUrl?: string;
  folder?: string;
  parseFn?: typeof resolveAndParseRecipe;
  onSaveRecipe?: (context: {
    recipe: Recipe;
    classified?: ParsePipelineResult['classified'];
    localPayload?: ParsePipelineResult['localPayload'];
    sourceUrl?: string;
  }) => Promise<{ recipeId?: string; isPrivate: boolean }>;
  onCopyRecipe?: (recipe: Recipe) => void;
  onExportRecipe?: (recipe: Recipe) => string;
}

export function App({
  initialUrl,
  initialRecipe,
  apiUrl,
  folder,
  parseFn = resolveAndParseRecipe,
  onSaveRecipe,
  onCopyRecipe,
  onExportRecipe,
}: AppProps) {
  const { exit } = useApp();
  const { width, height } = useTerminalViewport();
  const [phase, setPhase] = useState<AppPhase>(
    initialRecipe ? 'display' : initialUrl ? 'scraping' : 'idle',
  );
  const renderHeight = getRenderableHeight(height, width, phase);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => resolveInitialThemeMode());
  const [recipe, setRecipe] = useState<Recipe | null>(initialRecipe ?? null);
  const [scrapeStatus, setScrapeStatus] = useState<ScrapeStatus | null>(null);
  const [error, setError] = useState('');
  const [currentUrl, setCurrentUrl] = useState(initialUrl ?? initialRecipe?.originalUrl ?? '');
  const [actionNotice, setActionNotice] = useState<RecipeActionNotice | null>(null);
  const activeScrapeController = useRef<AbortController | null>(null);
  const lastParseResult = useRef<ParsePipelineResult | null>(null);
  const initialScrapeStarted = useRef(false);
  const hasManualThemeOverride = useRef(false);
  const savingInFlight = useRef(false);

  const wide = width >= 112;
  const shortViewport = renderHeight < 30;

  useDisplayPalette(theme.colors.recipePaper);

  const applyThemeMode = useCallback((mode: ThemeMode) => {
    setActiveTheme(mode);
    setThemeMode(mode);
  }, []);

  const handleToggleTheme = useCallback(() => {
    hasManualThemeOverride.current = true;
    applyThemeMode(toggleThemeMode(themeMode));
  }, [applyThemeMode, themeMode]);

  const cancelActiveScrape = useCallback(() => {
    activeScrapeController.current?.abort();
    activeScrapeController.current = null;
  }, []);

  const handleScrape = useCallback(async (input: string) => {
    cancelActiveScrape();
    const controller = new AbortController();
    activeScrapeController.current = controller;

    setCurrentUrl(input);
    setPhase('scraping');
    setError('');
    setActionNotice(null);
    lastParseResult.current = null;
    setScrapeStatus({ phase: 'browser', message: 'Starting\u2026' });

    try {
      const result = await parseFn(input, {
        apiUrl,
        folder,
        onStatus: (status) => {
          if (controller.signal.aborted || activeScrapeController.current !== controller) {
            return;
          }
          setScrapeStatus(status);
        },
        signal: controller.signal,
      });

      if (controller.signal.aborted || activeScrapeController.current !== controller) {
        return;
      }

      lastParseResult.current = result;
      setRecipe(result.recipe);
      if (result.warning) {
        setActionNotice({ tone: 'info', message: result.warning });
      }
      setPhase('display');
    } catch (err) {
      if (controller.signal.aborted || activeScrapeController.current !== controller) {
        return;
      }

      setError(err instanceof Error ? sanitizeTerminalText(err.message) : 'Failed to parse recipe');
      setPhase('error');
    } finally {
      if (activeScrapeController.current === controller) {
        activeScrapeController.current = null;
      }
    }
  }, [apiUrl, cancelActiveScrape, folder, parseFn]);

  const handleNewRecipe = useCallback(() => {
    setPhase('idle');
    setRecipe(null);
    setError('');
    setActionNotice(null);
    setScrapeStatus(null);
    setCurrentUrl('');
    lastParseResult.current = null;
  }, []);

  const handleSave = useCallback(async () => {
    if (!recipe || savingInFlight.current) {
      return;
    }

    if (recipe.saved) {
      setActionNotice({
        tone: 'success',
        message: recipe.isPrivate
          ? 'Already saved privately to your Parsely cookbook.'
          : 'Already saved to your Parsely cookbook.',
      });
      return;
    }

    savingInFlight.current = true;
    setActionNotice({ tone: 'info', message: 'Saving to Parsely cookbook…' });

    try {
      const context = {
        recipe,
        classified: lastParseResult.current?.classified,
        localPayload: lastParseResult.current?.localPayload,
        sourceUrl: currentUrl || recipe.originalUrl,
      };
      const saved = onSaveRecipe
        ? await onSaveRecipe(context)
        : await saveDisplayedRecipe(context, { apiUrl, folder });

      setRecipe((prev) => prev
        ? { ...prev, saved: true, recipeId: saved.recipeId ?? prev.recipeId, isPrivate: saved.isPrivate }
        : prev);
      setActionNotice({
        tone: 'success',
        message: saved.isPrivate
          ? 'Saved privately to your Parsely cookbook.'
          : 'Saved to your Parsely cookbook.',
      });
    } catch (err) {
      setActionNotice({
        tone: 'error',
        message: err instanceof Error ? sanitizeTerminalText(err.message) : 'Failed to save recipe.',
      });
    } finally {
      savingInFlight.current = false;
    }
  }, [apiUrl, currentUrl, folder, onSaveRecipe, recipe]);

  const handleCopy = useCallback(() => {
    if (!recipe) return;
    try {
      if (onCopyRecipe) {
        onCopyRecipe(recipe);
      } else {
        copyToClipboard(formatRecipeMarkdown(recipe));
      }
      setActionNotice({ tone: 'success', message: 'Copied Markdown to clipboard.' });
    } catch (err) {
      setActionNotice({
        tone: 'error',
        message: err instanceof Error ? sanitizeTerminalText(err.message) : 'Failed to copy Markdown.',
      });
    }
  }, [onCopyRecipe, recipe]);

  const handleExport = useCallback(() => {
    if (!recipe) return;
    try {
      const filePath = onExportRecipe
        ? onExportRecipe(recipe)
        : exportRecipeMarkdown(recipe);
      setActionNotice({ tone: 'success', message: `Exported Markdown to ${filePath}` });
    } catch (err) {
      setActionNotice({
        tone: 'error',
        message: err instanceof Error ? sanitizeTerminalText(err.message) : 'Failed to export Markdown.',
      });
    }
  }, [onExportRecipe, recipe]);

  useEffect(() => {
    if (initialRecipe || !initialUrl || initialScrapeStarted.current) {
      return;
    }

    initialScrapeStarted.current = true;
    void handleScrape(initialUrl);
  }, [handleScrape, initialRecipe, initialUrl]);

  useEffect(() => {
    return () => {
      cancelActiveScrape();
    };
  }, [cancelActiveScrape]);

  useEffect(() => {
    let cancelled = false;

    void detectPreferredThemeMode().then((mode) => {
      if (cancelled || hasManualThemeOverride.current || mode === themeMode) {
        return;
      }

      applyThemeMode(mode);
    });

    return () => {
      cancelled = true;
    };
  }, [applyThemeMode, themeMode]);

  useInput((input, key) => {
    if (isCtrlShortcut(input, key, 'c')) {
      cancelActiveScrape();
      exit();
      return;
    }

    if ((phase === 'display' || phase === 'scraping') && isThemeToggleShortcut(input, key)) {
      handleToggleTheme();
      return;
    }

    if (phase === 'display' && isDisplaySaveShortcut(input, key)) {
      void handleSave();
      return;
    }

    if (phase === 'display' && isDisplayCopyShortcut(input, key)) {
      handleCopy();
      return;
    }

    if (phase === 'display' && isDisplayExportShortcut(input, key)) {
      handleExport();
      return;
    }

    if (phase === 'display' && input === 'n') {
      handleNewRecipe();
      return;
    }

    if (phase === 'display' && isDisplayQuitShortcut(input, key)) {
      exit();
    }
  }, { isActive: phase === 'display' || phase === 'scraping' || phase === 'idle' || phase === 'error' });

  const renderIdle = () => (
    <LandingScreen width={width} height={renderHeight} onSubmit={handleScrape} onToggleTheme={handleToggleTheme} />
  );

  const renderScraping = () => (
    <LoadingScreen status={scrapeStatus} />
  );

  const renderDisplay = () => (
    <Box flexDirection="column" flexGrow={1}>
      {recipe && (
        <RecipeCard
          recipe={recipe}
          width={width}
          height={renderHeight}
          sourceUrl={currentUrl}
          actionNotice={actionNotice}
        />
      )}
    </Box>
  );

  const renderError = () => (
    <Box flexDirection={wide && !shortViewport ? 'row' : 'column'} gap={1} flexGrow={1}>
      <Box flexDirection="column" width={wide && !shortViewport ? '58%' : undefined}>
        <ErrorDisplay message={error} />
        <Panel title="Try another URL" eyebrow="Retry" accentColor={theme.colors.primary}>
          <URLInput onSubmit={handleScrape} onToggleTheme={handleToggleTheme} />
        </Panel>
      </Box>

      <Box flexDirection="column" flexGrow={1}>
        <Panel title="Pipeline" eyebrow="What happened" accentColor={theme.colors.secondary}>
          <PhaseRail phase={phase} status={scrapeStatus} recipe={recipe} />
        </Panel>
      </Box>
    </Box>
  );

  if (phase === 'display') {
    return (
      <Box flexDirection="column" width="100%" height={renderHeight}>
        {renderDisplay()}
      </Box>
    );
  }

  if (phase === 'idle') {
    return (
      <Box flexDirection="column" width="100%" height={renderHeight}>
        {renderIdle()}
      </Box>
    );
  }

  if (phase === 'scraping') {
    return (
      <Box flexDirection="column" width="100%" height={renderHeight}>
        {renderScraping()}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width="100%" height={renderHeight}>
      <Banner phase={phase} currentUrl={currentUrl} width={width} height={renderHeight} />

      <Box flexDirection="column" flexGrow={1}>
        {phase === 'error' && renderError()}
      </Box>

      <Footer phase={phase} width={width} />
    </Box>
  );
}
