import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useApp, useInput, type Key } from 'ink';
import { ErrorScreen } from './components/ErrorScreen.js';
import { LoadingScreen } from './components/LoadingScreen.js';
import { RecipeScreen, type RecipeNotice } from './components/RecipeScreen.js';
import { ThemeModeContext } from './components/Screen.js';
import { SignInScreen } from './components/SignInScreen.js';
import { readTyped, StartScreen, type StartInput } from './components/StartScreen.js';
import { useDisplayPalette } from './hooks/useDisplayPalette.js';
import { ScreenKeysContext, type KeyHandler } from './hooks/useScreenKeys.js';
import { useTerminalViewport } from './hooks/useTerminalViewport.js';
import { connect, signIn } from './services/account.js';
import { DEFAULT_PARSELY_API_URL, loadCredentials, resolveApiBaseUrl } from './services/credentials.js';
import type { CookbookRecipeSummary, ParselyClient } from './services/parsely-client.js';
import {
  copyToClipboard,
  exportRecipeMarkdown,
  formatRecipeMarkdown,
  fromMcpRecipeDetail,
} from './services/recipe-format.js';
import {
  mayBeSaved,
  notSavedWarning,
  resolveAndParseRecipe,
  saveDisplayedRecipe,
  type ParsePipelineOptions,
  type ParsePipelineResult,
} from './services/recipe-pipeline.js';
import type { Recipe } from './services/scraper.js';
import {
  detectPreferredThemeMode, getColorDepth, resolveColor, resolveInitialThemeMode, toggleThemeMode, type ThemeMode,
} from './theme.js';
import type { AccountStatus } from './ui/parts.js';
import { exitCodeForError, EXIT_CODES, ParselyApiError, ReadingError, SIGN_IN_ADVICE } from './utils/errors.js';
import { getUrlHost, sanitizeTerminalText } from './utils/helpers.js';
import { looksLikeLocalFilePath } from './utils/input.js';
import { apiKeysPageUrl, openInBrowser } from './utils/open-url.js';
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
import { fitText } from './utils/text-layout.js';

const RECENT_RECIPES = 20;
const NOTICE_TITLE_WIDTH = 30;

type AppPhase = 'idle' | 'sign-in' | 'scraping' | 'display' | 'error';

/** How saving a recipe ended, for a person who is no longer looking at it. */
export interface SaveOutcome {
  saved: boolean;
  message: string;
}

interface OpenRecipe {
  /** The request that got it. Tells whether it is still the current recipe when something finishes. */
  request: AbortController;
  recipe: Recipe;
  /** The site or file it comes from. */
  from: string;
  classified?: ParsePipelineResult['classified'];
  /** Ingredients or steps are missing, so there is nothing to save yet. */
  incomplete?: boolean;
  saving?: boolean;
  notice?: RecipeNotice;
}

type SavedRecipe = Pick<ParsePipelineResult, 'recipeId' | 'folderId' | 'isPrivate'>;

const READ_ONLY = 'Your key is read only, and saving needs Full access.';
const CHANGE_ENV_KEY = 'Change or unset PARSELY_API_KEY, then start again.';

/** This key is used instead of one that was saved here. */
const hasEnvKey = () => Boolean(process.env['PARSELY_API_KEY']?.trim());

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? sanitizeTerminalText(error.message) : fallback;
}

function isAuthError(error: unknown): boolean {
  return exitCodeForError(error) === EXIT_CODES.auth;
}

function isReadOnly(error: unknown): boolean {
  return error instanceof ParselyApiError && error.code === 'read_only';
}

/** An error with advice for the command line, in terms of the keys here. */
function forScreen(message: string, advice: string): string {
  return message.replace(/ ?Run `parsely login[^`]*`[^.]*\./, advice && ` ${advice}`);
}

const signInFromError = () => (hasEnvKey() ? CHANGE_ENV_KEY : 'Press esc, then ctrl+l, to sign in.');

/** Why a recipe is not saved, without what to do about it. */
function explainUnsaved(error: unknown): string {
  if (isReadOnly(error)) return `Not saved. ${READ_ONLY}`;
  if (error instanceof ParselyApiError && isAuthError(error)) return 'Not saved. Parsely rejected your key.';
  return sanitizeTerminalText(notSavedWarning(error)).replace(/ Please try again\.$/, '');
}

export interface AppProps {
  initialUrl?: string;
  initialRecipe?: Recipe;
  apiUrl?: string;
  /** Whether a recipe is saved as soon as it was read. By default it is, for a person who is signed in. */
  save?: ParsePipelineOptions['save'];
  /** Called when a save starts, with how it will end. It goes on after the app was closed. */
  onSave?: (outcome: Promise<SaveOutcome>) => void;
  openPage?: (url: string) => Promise<boolean>;
  onCopyRecipe?: (recipe: Recipe) => void;
  onExportRecipe?: (recipe: Recipe) => string;
  scrapeLocalUrl?: ParsePipelineOptions['scrapeLocalUrl'];
}

/** Signing in again stays with the server of the last sign-in. */
function getSignInUrl(apiUrl?: string): string {
  return resolveApiBaseUrl(apiUrl, process.env, loadCredentials()?.apiUrl);
}

function getKeysPage(apiUrl?: string): string {
  try {
    return apiKeysPageUrl(getSignInUrl(apiUrl));
  } catch {
    // Signing in explains what is wrong with the address.
    return apiKeysPageUrl(DEFAULT_PARSELY_API_URL);
  }
}

function readAccount(): AccountStatus {
  try {
    return loadCredentials() ? 'signed-in' : 'signed-out';
  } catch {
    return 'checking';
  }
}

export function App({
  initialUrl,
  initialRecipe,
  apiUrl,
  save = 'auto',
  onSave,
  openPage = openInBrowser,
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
  const [account, setAccount] = useState<AccountStatus>(
    // The start screen looks it up itself.
    () => (initialUrl || initialRecipe ? readAccount() : 'checking'),
  );
  const [needsOtherKey, setNeedsOtherKey] = useState(false);
  const [recent, setRecent] = useState<CookbookRecipeSummary[] | null>(null);
  const [cookbookProblem, setCookbookProblem] = useState<string>();
  const [startNotice, setStartNotice] = useState<string>();
  const [cookbookVersion, setCookbookVersion] = useState(0);
  const [pastedKey, setPastedKey] = useState<string>();
  const [keysPage, setKeysPage] = useState('');
  const [scrapeStatus, setScrapeStatus] = useState('');
  const [error, setError] = useState('');
  const [errorTips, setErrorTips] = useState<readonly string[]>([]);
  const [currentUrl, setCurrentUrl] = useState(initialUrl ?? '');
  const [opening, setOpening] = useState<CookbookRecipeSummary | null>(null);
  const [isGone, setIsGone] = useState(false);
  const currentRequest = useRef<AbortController | null>(null);
  const [open, setOpen] = useState<OpenRecipe | null>(() => {
    if (!initialRecipe) return null;
    currentRequest.current = new AbortController();
    return { request: currentRequest.current, recipe: initialRecipe, from: getUrlHost(initialRecipe.originalUrl) };
  });
  const startInput = useRef<StartInput>({ text: initialUrl ?? '' });
  const signInRequest = useRef<AbortController | null>(null);
  const client = useRef<ParselyClient | null>(null);
  const cookbookLoad = useRef<AbortController | null>(null);
  const cookbookStale = useRef(true);
  const searched = useRef(new Map<string, CookbookRecipeSummary[]>());
  const initialScrapeStarted = useRef(false);
  const hasManualThemeOverride = useRef(false);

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
      const rejected = isAuthError(err);
      if (rejected) setAccount('signed-out');
      setCookbookProblem(rejected && hasEnvKey()
        ? `Parsely rejected the key in PARSELY_API_KEY. ${CHANGE_ENV_KEY}`
        : forScreen(errorMessage(err, 'Could not load your cookbook.'), ''));
    }
  }, [apiUrl]);

  // The server allows a limited number of requests an hour, so ask again only when the list changed.
  useEffect(() => {
    if (phase === 'idle' && cookbookStale.current) void loadCookbook();
  }, [phase, cookbookVersion, loadCookbook]);

  /** A rejected key shows when the list is loaded again, and the start screen then offers to sign in. */
  const noteAuthError = useCallback((err: unknown) => {
    if (isAuthError(err) && !isReadOnly(err)) cookbookStale.current = true;
  }, []);

  useEffect(() => () => cookbookLoad.current?.abort(), []);

  const searchCookbook = useCallback(async (query: string, signal: AbortSignal) => {
    try {
      const result = await client.current?.searchRecipes(query, RECENT_RECIPES, signal);
      return result?.recipes ?? [];
    } catch (err) {
      if (!signal.aborted && isAuthError(err)) void loadCookbook();
      throw err;
    }
  }, [loadCookbook]);

  const handleToggleTheme = useCallback(() => {
    hasManualThemeOverride.current = true;
    setThemeMode(toggleThemeMode);
  }, []);

  /** Stops a reading. A save that has started goes on. */
  const leaveRecipe = useCallback(() => {
    currentRequest.current?.abort();
    currentRequest.current = null;
    setOpen(null);
  }, []);

  const startRequest = useCallback(() => {
    leaveRecipe();
    const request = new AbortController();
    currentRequest.current = request;
    setStartNotice(undefined);
    setError('');
    setPhase('scraping');
    return request;
  }, [leaveRecipe]);

  const show = useCallback((next: OpenRecipe) => {
    setOpen(next);
    setPhase('display');
  }, []);

  /** Changes what is known about a recipe, unless it is no longer the current one. */
  const updateOpen = useCallback((request: AbortController, change: (current: OpenRecipe) => Partial<OpenRecipe>) => {
    setOpen((current) => (current?.request === request ? { ...current, ...change(current) } : current));
  }, []);

  const tell = useCallback((tone: RecipeNotice['tone'], message: string) => {
    setOpen((current) => current && { ...current, notice: { tone, message } });
  }, []);

  const noteNewRecipe = useCallback(() => {
    cookbookStale.current = true;
    setCookbookVersion((version) => version + 1);
  }, []);

  const unsavedNotice = useCallback((err: unknown): RecipeNotice => {
    noteAuthError(err);
    const needsKey = isAuthError(err);
    if (needsKey) setNeedsOtherKey(true);
    const advice = !needsKey ? 'Press s to try again.' : hasEnvKey() ? CHANGE_ENV_KEY : 'Press s to sign in with another key.';
    return { tone: 'error', message: `${explainUnsaved(err)} ${advice}` };
  }, [noteAuthError]);

  const followSave = useCallback((request: AbortController, { name }: Recipe, saving: Promise<SavedRecipe>) => {
    const title = sanitizeTerminalText(name?.trim() || 'The recipe');
    updateOpen(request, () => ({ saving: true, notice: undefined }));
    const outcome = saving.then(({ recipeId, folderId, isPrivate }) => {
      noteNewRecipe();
      // Only what saving added. The text stays as this computer read it.
      updateOpen(request, ({ recipe, notice }) => ({
        saving: false,
        recipe: { ...recipe, saved: true, recipeId, folderId, isPrivate },
        notice: notice?.tone === 'info' ? undefined : notice,
      }));
      return { saved: true, message: `${title} was saved to your cookbook.` };
    }, (err: unknown) => {
      const notice = unsavedNotice(err);
      // Without an answer it can be saved after all.
      if (mayBeSaved(err)) noteNewRecipe();
      updateOpen(request, () => ({ saving: false, notice }));
      const describe = (recipeTitle: string) => explainUnsaved(err)
        .replace(/^Not saved\./, () => `${recipeTitle} was not saved.`).replace(/^This may/, () => `${recipeTitle} may`);
      if (currentRequest.current !== request) setStartNotice(describe(fitText(title, NOTICE_TITLE_WIDTH)));
      return { saved: false, message: describe(title) };
    });
    onSave?.(outcome);
  }, [noteNewRecipe, onSave, unsavedNotice, updateOpen]);

  const handleScrape = useCallback(async (input: string, saveIt = save) => {
    const request = startRequest();
    const isCurrent = () => currentRequest.current === request;
    const typed = readTyped(input);
    setOpening(null);
    setCurrentUrl(input);
    setScrapeStatus('Starting\u2026');
    let readHere: Recipe | undefined;
    let saving = false;
    const showRead = (next: Omit<OpenRecipe, 'request' | 'from'>) => {
      startInput.current = { text: '' };
      show({ request, from: typed.kind === 'recipe' ? typed.from : '', ...next });
    };

    const reading = resolveAndParseRecipe(input, {
      apiUrl,
      save: saveIt,
      signal: request.signal,
      scrapeLocalUrl,
      onRecipe: (recipe) => {
        readHere = recipe;
        showRead({ recipe });
      },
      onStatus: (message) => {
        if (!readHere) {
          if (isCurrent()) setScrapeStatus(message);
        } else if (!saving) {
          saving = true;
          followSave(request, readHere, reading.then((result) => {
            if (!result.saved) throw result.saveError;
            return result;
          }));
        } else {
          updateOpen(request, () => ({ notice: { tone: 'info', message } }));
        }
      },
    });

    try {
      const { recipe, classified, saved, warning, saveError } = await reading;
      updateOpen(request, () => ({ classified }));
      if (saving) return;
      if (saved) noteNewRecipe();
      if (!isCurrent()) return;
      let notice: RecipeNotice | undefined;
      if (warning?.endsWith(SIGN_IN_ADVICE)) {
        notice = { tone: 'info', message: warning.replace(SIGN_IN_ADVICE, 'Press s to sign in, and Parsely can read more pages.') };
      } else if (saveError) {
        notice = unsavedNotice(saveError);
      } else if (warning) {
        notice = { tone: 'info', message: warning };
      }
      showRead({ recipe, classified, incomplete: !readHere && recipe.source === 'browser', notice });
    } catch (err) {
      if (saving || !isCurrent()) return;
      noteAuthError(err);
      const isLink = !looksLikeLocalFilePath(input) && !/^(?:file|data):/i.test(input);
      setErrorTips(isLink ? readingTips(err) : []);
      const message = err instanceof ReadingError ? sanitizeTerminalText(err.problem) : errorMessage(err, 'Failed to parse recipe');
      setError(forScreen(message, signInFromError()));
      setPhase('error');
    }
  }, [apiUrl, followSave, noteAuthError, noteNewRecipe, save, scrapeLocalUrl, show, startRequest, unsavedNotice, updateOpen]);

  const handleOpen = useCallback(async (summary: CookbookRecipeSummary) => {
    if (!client.current) return;
    const request = startRequest();
    setOpening(summary);
    setIsGone(false);
    setScrapeStatus('');

    try {
      const { recipe: detail } = await client.current.getRecipe(summary.recipeId, request.signal);
      if (request.signal.aborted) return;
      const recipe = fromMcpRecipeDetail(detail);
      show({
        request,
        recipe,
        from: getUrlHost(recipe.originalUrl),
        notice: recipe.truncated ? { tone: 'info', message: 'This recipe is very long and Parsely shortened it.' } : undefined,
      });
    } catch (err) {
      if (request.signal.aborted) return;
      noteAuthError(err);
      const gone = exitCodeForError(err) === EXIT_CODES.notFound;
      if (gone) cookbookStale.current = true;
      setIsGone(gone);
      setError(gone
        ? 'This recipe is no longer in your cookbook.'
        : forScreen(errorMessage(err, 'Could not open this recipe.'), signInFromError()));
      setPhase('error');
    }
  }, [noteAuthError, show, startRequest]);

  const openSignIn = useCallback((apiKey?: string) => {
    setPastedKey(apiKey);
    setKeysPage(getKeysPage(apiUrl));
    setPhase('sign-in');
  }, [apiUrl]);

  const saveOpenRecipe = useCallback(({ request, recipe, classified, incomplete }: OpenRecipe) => {
    // Now that there is an account, Parsely can read what this computer could not.
    if (incomplete) void handleScrape(currentUrl, 'auto');
    else followSave(request, recipe, saveDisplayedRecipe({ recipe, classified, sourceUrl: recipe.originalUrl }, { apiUrl }));
  }, [apiUrl, currentUrl, followSave, handleScrape]);

  const needsSignIn = (account === 'signed-out' || needsOtherKey) && !hasEnvKey();
  const isUnsaved = Boolean(open && !open.recipe.saved && !open.saving);
  const handleSave = useCallback(() => {
    if (!open || open.saving) return;
    if (open.recipe.saved) tell('success', 'This recipe is already in your cookbook.');
    else if (needsSignIn) openSignIn();
    else saveOpenRecipe(open);
  }, [needsSignIn, open, openSignIn, saveOpenRecipe, tell]);

  const handleSignIn = useCallback(async (apiKey: string) => {
    if (hasEnvKey()) {
      throw new Error('PARSELY_API_KEY is set in your shell and is used instead of a saved key. Unset it first.');
    }
    const request = new AbortController();
    signInRequest.current = request;
    const { readOnly } = await signIn(apiKey, { baseUrl: getSignInUrl(apiUrl), signal: request.signal });
    setRecent(null);
    setNeedsOtherKey(readOnly);
    if (open) {
      cookbookStale.current = true;
      setAccount('signed-in');
      setPhase('display');
      if (!isUnsaved) {
        if (readOnly) tell('error', `${READ_ONLY} Press ctrl+l to use another key.`);
      } else if (readOnly) tell('error', `Not saved. ${READ_ONLY} Press s to sign in with another key.`);
      else saveOpenRecipe(open);
    } else {
      await loadCookbook();
      if (request.signal.aborted) return;
      if (readOnly) setStartNotice(`${READ_ONLY} Press ctrl+l to use another key.`);
      setPhase('idle');
    }
    setPastedKey(undefined);
  }, [apiUrl, isUnsaved, loadCookbook, open, saveOpenRecipe, tell]);

  /** Back to the recipe that asked to sign in, or to the start screen, which still holds what was typed. */
  const handleBack = useCallback(() => {
    setPastedKey(undefined);
    signInRequest.current?.abort();
    if (phase === 'sign-in' && open) {
      setPhase('display');
      return;
    }
    leaveRecipe();
    setPhase('idle');
  }, [leaveRecipe, open, phase]);

  const recipe = open?.recipe;
  const handleCopy = useCallback(() => {
    if (!recipe) return;
    try {
      if (onCopyRecipe) {
        onCopyRecipe(recipe);
      } else {
        copyToClipboard(formatRecipeMarkdown(recipe));
      }
      tell('success', 'Copied Markdown to clipboard.');
    } catch (err) {
      tell('error', errorMessage(err, 'Failed to copy Markdown.'));
    }
  }, [onCopyRecipe, recipe, tell]);

  const handleExport = useCallback(() => {
    if (!recipe) return;
    try {
      const filePath = onExportRecipe
        ? onExportRecipe(recipe)
        : exportRecipeMarkdown(recipe);
      tell('success', `Exported Markdown to ${filePath}`);
    } catch (err) {
      tell('error', errorMessage(err, 'Failed to export Markdown.'));
    }
  }, [onExportRecipe, recipe, tell]);

  useEffect(() => {
    if (initialRecipe || !initialUrl || initialScrapeStarted.current) {
      return;
    }

    initialScrapeStarted.current = true;
    void handleScrape(initialUrl);
  }, [handleScrape, initialRecipe, initialUrl]);

  useEffect(() => () => {
    currentRequest.current?.abort();
    signInRequest.current?.abort();
  }, []);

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
    if (isCtrlShortcut(input, key, 'c')) {
      exit();
      return;
    }

    if (isThemeToggleShortcut(input, key)) {
      handleToggleTheme();
      return;
    }

    screenKeys.current?.(input, key);
    if (phase !== 'display') return;
    if (isDisplaySaveShortcut(input, key)) handleSave();
    else if (isCtrlShortcut(input, key, 'l') && needsSignIn) openSignIn();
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

  const keepStartInput = useCallback((input: StartInput) => {
    startInput.current = input;
  }, []);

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
          <SignInScreen
            {...size}
            account={account}
            title={isUnsaved ? 'Sign in to save this recipe' : undefined}
            initialKey={pastedKey}
            keysPage={keysPage}
            openPage={openPage}
            onSignIn={handleSignIn}
            onBack={handleBack}
          />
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
        return open && (
          <RecipeScreen
            {...size}
            recipe={open.recipe}
            from={open.from}
            saving={open.saving}
            needsSignIn={needsSignIn}
            notice={open.notice}
          />
        );
      case 'error':
        return (
          <ErrorScreen
            {...size}
            account={account}
            message={error}
            tips={opening ? [] : errorTips}
            onRetry={opening && isGone ? undefined : () => void (opening ? handleOpen(opening) : handleScrape(currentUrl))}
            onBack={handleBack}
          />
        );
      default:
        return (
          <StartScreen
            {...size}
            account={account}
            needsSignIn={needsSignIn}
            recent={recent}
            problem={cookbookProblem}
            notice={startNotice}
            initialInput={startInput.current}
            onInput={keepStartInput}
            searched={searched.current}
            search={searchCookbook}
            onGetRecipe={(input) => void handleScrape(input)}
            onOpenRecipe={(summary) => void handleOpen(summary)}
            onRetry={() => void loadCookbook()}
            onSignIn={(apiKey) => {
              if (apiKey) startInput.current = { text: '' };
              openSignIn(apiKey);
            }}
            onDismissNotice={() => setStartNotice(undefined)}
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
