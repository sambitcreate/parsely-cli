import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

function isFile(path: string): boolean {
  return existsSync(resolve(path.replace(/^~(?=\/)/, () => homedir())));
}

/** A file dragged into a terminal arrives as a shell would need it, with quotes or backslashes. */
export function readDroppedPath(typed: string): string {
  const text = typed.trim();
  if (!/['"\\]/.test(text) || isFile(text)) return text;
  const path = text.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, '$1$2$3');
  return /^~?\//.test(path) || isFile(path) ? path : text;
}
