import React, { type ComponentType, type ReactElement } from 'react';
import { render } from 'ink';
import { App, type AppProps } from './app.js';
import type { Recipe } from './services/scraper.js';
import {
  createFrameWriter,
  createSynchronizedWriteProxy,
  resetDefaultTerminalBackground,
  shouldUseDisplayPalette,
  shouldUseSynchronizedOutput,
  type EnvMap,
} from './utils/terminal.js';

interface InkRenderOptions {
  exitOnCtrlC: boolean;
  stdout: NodeJS.WriteStream;
}

interface InkRenderInstance {
  waitUntilExit(): Promise<void>;
}

type InkRender = (tree: ReactElement, options: InkRenderOptions) => InkRenderInstance;

export interface CliRuntimeDependencies {
  AppComponent?: ComponentType<AppProps>;
  apiUrl?: string;
  createSynchronizedWriteProxy?: (stdout: NodeJS.WriteStream) => NodeJS.WriteStream;
  env?: EnvMap;
  folder?: string;
  initialRecipe?: Recipe;
  renderApp?: InkRender;
  resetDefaultTerminalBackground?: () => string;
  shouldUseDisplayPalette?: (env?: EnvMap) => boolean;
  shouldUseSynchronizedOutput?: (env?: EnvMap) => boolean;
  stdout?: NodeJS.WriteStream;
}

// Rows fill the screen to its edge. Without line wrapping (mode 7), a character that the terminal draws
// wider than expected cannot push the end of a row onto the next one.
export const ENTER_ALT_SCREEN = '\u001B[?1049h\u001B[?7l\u001B[2J\u001B[H';
export const EXIT_ALT_SCREEN = '\u001B[?7h\u001B[?1049l';

export async function runCli(
  initialUrl?: string,
  dependencies: CliRuntimeDependencies = {},
): Promise<void> {
  const stdout = dependencies.stdout ?? process.stdout;
  const env = dependencies.env ?? process.env;
  const useAltScreen = stdout.isTTY === true;
  const renderApp = dependencies.renderApp ?? render;
  const AppComponent = dependencies.AppComponent ?? App;
  const shouldUseSyncOutput = dependencies.shouldUseSynchronizedOutput ?? shouldUseSynchronizedOutput;
  const shouldUsePalette = dependencies.shouldUseDisplayPalette ?? shouldUseDisplayPalette;
  const wrapStdout = dependencies.createSynchronizedWriteProxy ?? createSynchronizedWriteProxy;
  const resetPalette = dependencies.resetDefaultTerminalBackground ?? resetDefaultTerminalBackground;
  const inkStdout = useAltScreen
    ? createFrameWriter(shouldUseSyncOutput(env) ? wrapStdout(stdout) : stdout)
    : stdout;

  if (useAltScreen) {
    stdout.write(ENTER_ALT_SCREEN);
  }

  const appProps: AppProps = {
    initialUrl,
    ...(dependencies.initialRecipe ? { initialRecipe: dependencies.initialRecipe } : {}),
    ...(dependencies.apiUrl ? { apiUrl: dependencies.apiUrl } : {}),
    ...(dependencies.folder ? { folder: dependencies.folder } : {}),
  };

  try {
    const instance = renderApp(React.createElement(AppComponent, appProps), {
      exitOnCtrlC: false,
      stdout: inkStdout,
    });
    await instance.waitUntilExit();
  } finally {
    // Terminal cleanup is best-effort; a broken pipe or destroyed stream should
    // not mask the original error that triggered teardown.
    try {
      const paletteEnabled = useAltScreen && shouldUsePalette(env);

      if (paletteEnabled) {
        stdout.write(resetPalette());
      }

      if (useAltScreen) {
        stdout.write(EXIT_ALT_SCREEN);
      }

      if (paletteEnabled) {
        stdout.write(resetPalette());
      }
    } catch {
      // Ignore cleanup errors (EPIPE, ERR_STREAM_DESTROYED, etc.)
    }
  }
}
