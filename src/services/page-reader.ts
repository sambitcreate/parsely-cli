import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { extractRecipeFromHtml } from './page-recipe.js';
import type { Recipe } from './scraper.js';

interface PageToRead {
  html: string;
  /** Resolves relative image addresses. A local file has none. */
  pageUrl?: string;
}

function startThread(page: PageToRead): Worker {
  const file = import.meta.url;
  if (!file.endsWith('.ts')) return new Worker(new URL(file), { workerData: page });
  // Only when this runs from its source, as in the tests: a new thread cannot load TypeScript by itself.
  const boot = `import(${JSON.stringify(import.meta.resolve('tsx/esm/api'))})
    .then(({ register }) => { register(); return import(${JSON.stringify(file)}); })`;
  return new Worker(boot, { eval: true, workerData: page });
}

/**
 * Finds the recipe in a page on a thread of its own. A page can be made to keep a parser busy
 * for hours, and only another thread can be stopped then. Rejects when `signal` stops it, or
 * when the page is more than the parser can take.
 */
export async function readRecipeInPage(html: string, pageUrl: string | undefined, signal: AbortSignal): Promise<Recipe | null> {
  signal.throwIfAborted();
  const worker = startThread({ html, pageUrl });
  const stop = () => void worker.terminate();
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(signal.reason ?? new Error('The page reader stopped.')));
    });
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

if (!isMainThread) {
  const { html, pageUrl } = workerData as PageToRead;
  parentPort!.postMessage(extractRecipeFromHtml(html, pageUrl));
}
