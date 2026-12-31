import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useApp, useInput, type Key } from 'ink';
import { ErrorScreen } from './components/ErrorScreen.js';
import { LoadingScreen } from './components/LoadingScreen.js';
import { RecipeScreen, type RecipeNotice } from './components/RecipeScreen.js';
import { ThemeModeContext } from './components/Screen.js';
import { SignInScreen } from './components/SignInScreen.js';
import { readTyped, StartScreen } from './components/StartScreen.js';
import { useDisplayPalette } from './hooks/useDisplayPalette.js';
import { ScreenKeysContext, type KeyHandler } from './hooks/useScreenKeys.js';
import { useTerminalViewport } from './hooks/useTerminalViewport.js';
import { connect, signIn } from './services/account.js';
import { loadCredentials, resolveApiBaseUrl } from './services/credentials.js';
import type { CookbookRecipeSummary, ParselyClient } from './services/parsely-client.js';
import {
  copyToClipboard,
  exportRecipeMarkdown,
  formatRecipeMarkdown,
  fromMcpRecipeDetail,
} from './services/recipe-format.js';
import {
  resolveAndParseRecipe,
  saveDisplayedRecipe,
  type ParsePipelineOptions,
  type ParsePipelineResult,
} from './services/recipe-pipeline.js';
import { findChrome, type Recipe, type ScrapeStatus } from './services/scraper.js';
import {
  detectPreferredThemeMode, getColorDepth, resolveColor, resolveInitialThemeMode, toggleThemeMode, type ThemeMode,
} from './theme.js';
import type { AccountStatus } from './ui/parts.js';
import { exitCodeForError, EXIT_CODES } from './utils/errors.js';
import { getUrlHost, sanitizeTerminalText } from './utils/helpers.js';
import {
  isCtrlShortcut,
  isDisplayCopyShortcut,
  isDisplayExportShortcut,
  isDisplayQuitShortcut,
  isDisplaySaveShortcut,
  isThemeToggleShortcut,
} from './utils/shortcuts.js';
import { readingTips } from './utils/reading-tips.js';
import { getRenderableHeight } from './utils/terminal.js';

const RECENT_RECIPES = 20;

type AppPhase = 'idle' | 'sign-in' | 'scraping' | 'display' | 'error';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? sanitizeTerminalText(error.message) : fallback;
}

export interface AppProps {
  initialUrl?: string;
  initialRecipe?: Recipe;
  apiUrl?: string;
  folder?: string;
  onSaveRecipe?: (context: {
    recipe: Recipe;
    classified?: ParsePipelineResult['classified'];
    sourceUrl?: string;
  }) => Promise<{ recipeId?: string; isPrivate: boolean }>;
  onCopyRecipe?: (recipe: Recipe) => void;
  onExportRecipe?: (recipe: Recipe) => string;
  scrapeLocalUrl?: ParsePipelineOptions['scrapeLocalUrl'];
}

/** Signing in again stays with the server of the last sign-in. */
function getSignInUrl(apiUrl?: string): string {
  return resolveApiBaseUrl(apiUrl, process.env, loadCredentials()?.apiUrl);
}

function getSignInHost(apiUrl?: string): string {
  try {
    return getUrlHost(getSignInUrl(apiUrl));
  } catch {
    // Signing in explains what is wrong with the address.
    return 'parsely.us';
  }
}

export function App({
  initialUrl,
  initialRecipe,
  apiUrl,
  folder,
  onSaveRecipe,
  onCopyRecipe,
  onExportRecipe,
  scrapeLocalUrl,
}: AppProps) {
  const { exit } = useApp();
  const { width, height } = useTerminalViewport();
  const renderHeight = getRenderableHeight(height);
  const [phase, setPhase] = useState<AppPhase>(
    initialRecipe ? 'display' : initialUrl ? 'scraping' : 'idle',
  );
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => resolveInitialThemeMode());
  const [account, setAccount] = useState<AccountStatus>('checking');
  const [recent, setRecent] = useState<CookbookRecipeSummary[] | null>(null);
  const [cookbookProblem, setCookbookProblem] = useState<string>();
  const [startNotice, setStartNotice] = useState<string>();
  const [cookbookVersion, setCookbookVersion] = useState(0);
  const [pastedKey, setPastedKey] = useState<string>();
  const [signInHost, setSignInHost] = useState('');
  const [recipe, setRecipe] = useState<Recipe | null>(initialRecipe ?? null);
  const [scrapeStatus, setScrapeStatus] = useState<ScrapeStatus | null>(null);
  const [error, setError] = useState('');
  const [errorTips, setErrorTips] = useState<readonly string[]>([]);
  const [currentUrl, setCurrentUrl] = useState(initialUrl ?? initialRecipe?.originalUrl ?? '');
  const [actionNotice, setActionNotice] = useState<RecipeNotice | null>(null);
  const [opening, setOpening] = useState<CookbookRecipeSummary | null>(null);
  const client = useRef<ParselyClient | null>(null);
  const cookbookLoad = useRef<AbortController | null>(null);
  const cookbookStale = useRef(true);
  const searched = useRef(new Map<string, CookbookRecipeSummary[]>());
  const activeScrapeController = useRef<AbortController | null>(null);
  const lastParseResult = useRef<ParsePipelineResult | null>(null);
  const initialScrapeStarted = useRef(false);
  const hasManualThemeOverride = useRef(false);
  const savingInFlight = useRef(false);
  const shownRecipe = useRef(recipe);
  shownRecipe.current = recipe;

  useDisplayPalette(resolveColor('canvas', 0.5, themeMode, getColorDepth()));

  const loadCookbook = useCallback(async () => {
    cookbookLoad.current?.abort();
    const controller = new AbortController();
    cookbookLoad.current = controller;
    cookbookStale.current = false;
    searched.current.clear();
    setCookbookProblem(undefined);
    try {
      client.current = connect({ apiUrl });
      if (!client.current) {
        setAccount('signed-out');
        return;
      }
      setAccount('signed-in');
      const { recipes } = await client.current.listRecipes({ limit: RECENT_RECIPES }, controller.signal);
      if (!controller.signal.aborted) setRecent(recipes);
    } catch (err) {
      if (controller.signal.aborted) return;
      cookbookStale.current = true;
      // A rejected key is as good as none, so offer to sign in again.
      const rejected = exitCodeForError(err) === EXIT_CODES.auth;
      if (rejected) setAccount('signed-out');
      setCookbookProblem(rejected && process.env['PARSELY_API_KEY']?.trim()
        ? 'Parsely rejected the key in PARSELY_API_KEY. Change or unset it, then start again.'
        : errorMessage(err, 'Could not load your cookbook.'));
    }
  }, [apiUrl]);

  // The server allows a limited number of requests an hour, so ask again only when the list changed.
  useEffect(() => {
    if (phase === 'idle' && cookbookStale.current) void loadCookbook();
  }, [phase, cookbookVersion, loadCookbook]);

  /** A rejected key shows when the list is loaded again, and the start screen then offers to sign in. */
  const noteAuthError = useCallback((err: unknown) => {
    if (exitCodeForError(err) === EXIT_CODES.auth) cookbookStale.current = true;
  }, []);

  useEffect(() => () => cookbookLoad.current?.abort(), []);

  const searchCookbook = useCallback(async (query: string, signal: AbortSignal) => {
    try {
      const result = await client.current?.searchRecipes(query, RECENT_RECIPES, signal);
      return result?.recipes ?? [];
    } catch (err) {
      if (!signal.aborted && exitCodeForError(err) === EXIT_CODES.auth) void loadCookbook();
      throw err;
    }
  }, [loadCookbook]);

  const handleToggleTheme = useCallback(() => {
    hasManualThemeOverride.current = true;
    setThemeMode(toggleThemeMode);
  }, []);

  const cancelActiveScrape = useCallback(() => {
    activeScrapeController.current?.abort();
    activeScrapeController.current = null;
  }, []);

  const startRequest = useCallback(() => {
    cancelActiveScrape();
    const controller = new AbortController();
    activeScrapeController.current = controller;
    setStartNotice(undefined);
    return controller;
  }, [cancelActiveScrape]);

  const handleScrape = useCallback(async (input: string) => {
    const controller = startRequest();
    setOpening(null);
    setCurrentUrl(input);
    setPhase('scraping');
    setError('');
    setActionNotice(null);
    lastParseResult.current = null;
    setScrapeStatus({ phase: 'browser', message: 'Starting\u2026' });
    let readHere = false;

    try {
      const result = await resolveAndParseRecipe(input, {
        apiUrl,
        folder,
        onStatus: (status) => {
          if (status.phase === 'browser') readHere = true;
          setScrapeStatus(status);
        },
        signal: controller.signal,
        scrapeLocalUrl,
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

      const hasChrome = !readHere || Boolean(await findChrome());
      if (controller.signal.aborted) return;
      noteAuthError(err);
      setErrorTips(readingTips(err, { readHere, signedIn: Boolean(loadCredentials()), hasChrome }));
      setError(errorMessage(err, 'Failed to parse recipe'));
      setPhase('error');
    } finally {
      if (activeScrapeController.current === controller) {
        activeScrapeController.current = null;
      }
    }
  }, [apiUrl, folder, noteAuthError, scrapeLocalUrl, startRequest]);

  const handleOpen = useCallback(async (summary: CookbookRecipeSummary) => {
    if (!client.current) return;
    const controller = startRequest();
    setOpening(summary);
    setCurrentUrl('');
    setPhase('scraping');
    setError('');
    setActionNotice(null);
    setScrapeStatus(null);
    lastParseResult.current = null;

    try {
      const { recipe: detail } = await client.current.getRecipe(summary.recipeId, controller.signal);
      if (controller.signal.aborted) return;
      const opened = fromMcpRecipeDetail(detail);
      setRecipe(opened);
      setCurrentUrl(opened.originalUrl ?? '');
      if (opened.truncated) {
        setActionNotice({ tone: 'info', message: 'This recipe is very long and Parsely shortened it.' });
      }
      setPhase('display');
    } catch (err) {
      if (controller.signal.aborted) return;
      noteAuthError(err);
      setError(errorMessage(err, 'Could not open this recipe.'));
      setPhase('error');
    }
  }, [noteAuthError, startRequest]);

  const handleSignIn = useCallback(async (apiKey: string) => {
    if (process.env['PARSELY_API_KEY']?.trim()) {
      throw new Error('PARSELY_API_KEY is set in your shell and is used instead of a saved key. Unset it first.');
    }
    const { signal } = startRequest();
    await signIn(apiKey, { baseUrl: getSignInUrl(apiUrl), signal });
    setRecent(null);
    await loadCookbook();
    if (signal.aborted) return;
    setPastedKey(undefined);
    setPhase((current) => (current === 'sign-in' ? 'idle' : current));
  }, [apiUrl, loadCookbook, startRequest]);

  /** Back to the start screen. After a failure it still holds what was typed. */
  const handleBack = useCallback(() => {
    cancelActiveScrape();
    if (phase === 'display') setCurrentUrl('');
    setPastedKey(undefined);
    setPhase('idle');
    setRecipe(null);
    setActionNotice(null);
  }, [cancelActiveScrape, phase]);

  const handleSave = useCallback(async () => {
    if (!recipe) return;
    if (savingInFlight.current) {
      setActionNotice({ tone: 'info', message: 'Still saving\u2026' });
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
        sourceUrl: currentUrl || recipe.originalUrl,
      };
      const saved = onSaveRecipe
        ? await onSaveRecipe(context)
        : await saveDisplayedRecipe(context, { apiUrl, folder });

      cookbookStale.current = true;
      setCookbookVersion((version) => version + 1);
      // Another recipe can be on screen by now.
      if (shownRecipe.current !== recipe) return;
      setRecipe({ ...recipe, saved: true, recipeId: saved.recipeId ?? recipe.recipeId, isPrivate: saved.isPrivate });
      setActionNotice({
        tone: 'success',
        message: saved.isPrivate
          ? 'Saved privately to your Parsely cookbook.'
          : 'Saved to your Parsely cookbook.',
      });
    } catch (err) {
      noteAuthError(err);
      const message = errorMessage(err, 'Failed to save recipe.');
      if (shownRecipe.current === recipe) setActionNotice({ tone: 'error', message });
      else setStartNotice(`${recipe.name?.trim() || 'The recipe'} was not saved. ${message}`);
    } finally {
      savingInFlight.current = false;
    }
  }, [apiUrl, currentUrl, folder, noteAuthError, onSaveRecipe, recipe]);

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
        message: errorMessage(err, 'Failed to copy Markdown.'),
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
        message: errorMessage(err, 'Failed to export Markdown.'),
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

      setThemeMode(mode);
    });

    return () => {
      cancelled = true;
    };
  }, [themeMode]);

  const screenKeys = useRef<KeyHandler | null>(null);
  const handleKey = (input: string, key: Key) => {
    // Keys pressed fast enough arrive as one piece, and Ctrl+C must work in any of them.
    if (isCtrlShortcut(input, key, 'c') || input.includes('\u0003')) {
      cancelActiveScrape();
      exit();
      return;
    }

    if (isThemeToggleShortcut(input, key)) {
      handleToggleTheme();
      return;
    }

    screenKeys.current?.(input, key);
    if (phase !== 'display') return;
    if (isDisplaySaveShortcut(input, key)) void handleSave();
    else if (isDisplayCopyShortcut(input, key)) handleCopy();
    else if (isDisplayExportShortcut(input, key)) handleExport();
    else if (isDisplayQuitShortcut(input, key)) exit();
    else if (key.escape || input === 'n') handleBack();
  };
  const latestKeyHandler = useRef(handleKey);
  useLayoutEffect(() => {
    latestKeyHandler.current = handleKey;
  });
  useInput(useCallback((input: string, key: Key) => latestKeyHandler.current(input, key), []));

  const size = { width, height: renderHeight };
  const typed = readTyped(currentUrl);

  const getTitle = () => {
    if (opening) return `Opening ${opening.title}`;
    // An API key given by mistake must not be shown.
    if (typed.kind === 'key') return 'Getting the recipe';
    return `Getting the recipe from ${typed.kind === 'recipe' ? typed.from : currentUrl}`;
  };

  const renderPhase = () => {
    switch (phase) {
      case 'sign-in':
        return (
          <SignInScreen {...size} initialKey={pastedKey} host={signInHost} onSignIn={handleSignIn} onBack={handleBack} />
        );
      case 'scraping':
        return (
          <LoadingScreen
            {...size}
            account={account}
            title={getTitle()}
            status={scrapeStatus}
            onBack={handleBack}
          />
        );
      case 'display':
        return recipe && <RecipeScreen {...size} recipe={recipe} sourceUrl={currentUrl} notice={actionNotice} />;
      case 'error':
        return (
          <ErrorScreen
            {...size}
            account={account}
            message={error}
            tips={opening ? [] : errorTips}
            onRetry={() => void (opening ? handleOpen(opening) : handleScrape(currentUrl))}
            onBack={handleBack}
          />
        );
      default:
        return (
          <StartScreen
            {...size}
            account={account}
            recent={recent}
            problem={cookbookProblem}
            notice={startNotice}
            initialText={currentUrl}
            searched={searched.current}
            search={searchCookbook}
            onGetRecipe={(input) => void handleScrape(input)}
            onOpenRecipe={(summary) => void handleOpen(summary)}
            onRetry={() => void loadCookbook()}
            onSignIn={({ apiKey, text = '' }) => {
              setPastedKey(apiKey);
              setCurrentUrl(text);
              setSignInHost(getSignInHost(apiUrl));
              setPhase('sign-in');
            }}
          />
        );
    }
  };

  return (
    <ThemeModeContext.Provider value={themeMode}>
      <ScreenKeysContext.Provider value={screenKeys}>{renderPhase()}</ScreenKeysContext.Provider>
    </ThemeModeContext.Provider>
  );
}
