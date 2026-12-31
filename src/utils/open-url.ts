import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** How long an opener that keeps running has to report a problem. */
const FAILURE_WINDOW_MS = 1_500;

interface OpenOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  launch?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

function webAddress(url: string): string | null {
  try {
    const { protocol, href } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' ? href : null;
  } catch {
    return null;
  }
}

/** Opens a web page in the browser. False when that is not possible here, so the caller can print the link. */
export async function openInBrowser(
  url: string,
  { platform = process.platform, env = process.env, launch = spawn }: OpenOptions = {},
): Promise<boolean> {
  const address = webAddress(url);
  const isRemote = Boolean(env['SSH_CONNECTION'] || env['SSH_TTY']);
  const hasScreen = platform === 'darwin' || platform === 'win32' || Boolean(env['DISPLAY'] || env['WAYLAND_DISPLAY']);
  if (!address || isRemote || !hasScreen) return false;

  const [command, ...args] = platform === 'darwin' ? ['open']
    : platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler'] : ['xdg-open'];
  return await new Promise<boolean>((resolve) => {
    const child = launch(command!, [...args, address], { stdio: 'ignore', detached: true });
    const timer = setTimeout(() => resolve(true), FAILURE_WINDOW_MS);
    const finish = (opened: boolean) => {
      clearTimeout(timer);
      resolve(opened);
    };
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
    child.unref();
  });
}

/** Where a person makes an API key. */
export function apiKeysPageUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/settings/api-keys`;
}
