import React, { type ComponentType, type ReactElement } from 'react';
import { render } from 'ink';
import { App, type AppProps, type SaveOutcome } from './app.js';
import type { Recipe } from './services/scraper.js';
import {
  createFrameWriter,
  createKeyReader,
  createSynchronizedWriteProxy,
  resetDefaultTerminalBackground,
  shouldUseDisplayPalette,
  shouldUseSynchronizedOutput,
  type EnvMap,
} from './utils/terminal.js';
import { EXIT_CODES } from './utils/errors.js';

interface InkRenderOptions {
  exitOnCtrlC: boolean;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
}

interface InkRenderInstance {
  unmount?(): void;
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
  save?: AppProps['save'];
  shouldUseDisplayPalette?: (env?: EnvMap) => boolean;
  shouldUseSynchronizedOutput?: (env?: EnvMap) => boolean;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  stdout?: NodeJS.WriteStream;
}

// Rows fill the screen to its edge. Without line wrapping (mode 7), a character that the terminal draws
// wider than expected cannot push the end of a row onto the next one.
export const ENTER_ALT_SCREEN = '\u001B[?1049h\u001B[?7l\u001B[2J\u001B[H';
export const EXIT_ALT_SCREEN = '\u001B[?7h\u001B[?1049l';

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;

/** Waits for saves that still run after the screen was closed. Ctrl+C is a plain interrupt again, and ends it. */
async function finishSaves(saves: ReadonlySet<Promise<SaveOutcome>>, stderr: Pick<NodeJS.WriteStream, 'write'>): Promise<void> {
  if (saves.size === 0) return;
  stderr.write('Finishing the save\u2026\n');
  for (const { saved, message } of await Promise.all(saves)) {
    stderr.write(`${message}\n`);
    if (!saved) process.exitCode = EXIT_CODES.error;
  }
}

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

  let instance: InkRenderInstance | undefined;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    // Terminal cleanup is best-effort; a broken pipe or destroyed stream should
    // not mask the original error that triggered teardown.
    try {
      const paletteEnabled = useAltScreen && shouldUsePalette(env);

      // Ink writes its last frame now, not after the screen was switched back.
      instance?.unmount?.();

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
  };
  const leaveOnSignal = (signal: NodeJS.Signals) => {
    leave();
    process.exit(128 + SIGNALS[signal as keyof typeof SIGNALS]);
  };

  if (useAltScreen) {
    // A signal or a crash must not leave the shell on the alternate screen. The monitor runs
    // before Node prints the error, so the error stays readable.
    for (const signal of Object.keys(SIGNALS)) process.once(signal, leaveOnSignal);
    process.once('uncaughtExceptionMonitor', leave);
    process.once('exit', leave);
    stdout.write(ENTER_ALT_SCREEN);
  }

  const saves = new Set<Promise<SaveOutcome>>();
  const appProps: AppProps = {
    initialUrl,
    save: dependencies.save,
    onSave: (outcome) => {
      saves.add(outcome);
      void outcome.then(() => saves.delete(outcome));
    },
    ...(dependencies.initialRecipe ? { initialRecipe: dependencies.initialRecipe } : {}),
    ...(dependencies.apiUrl ? { apiUrl: dependencies.apiUrl } : {}),
    ...(dependencies.folder ? { folder: dependencies.folder } : {}),
  };

  try {
    instance = renderApp(React.createElement(AppComponent, appProps), {
      exitOnCtrlC: false,
      stdin: createKeyReader(process.stdin),
      stdout: inkStdout,
    });
    await instance.waitUntilExit();
    leave();
    await finishSaves(saves, dependencies.stderr ?? process.stderr);
  } finally {
    leave();
    for (const signal of Object.keys(SIGNALS)) process.off(signal, leaveOnSignal);
    process.off('uncaughtExceptionMonitor', leave);
    process.off('exit', leave);
  }
}
