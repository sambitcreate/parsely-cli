/** With `node --import`, makes loading the UI, the browser driver or the HTML parser fail. */
import { register } from 'node:module';

const hook = `export async function resolve(name, context, next) {
  if (/^(ink|react|puppeteer-core|cheerio|zod)$/.test(name)) throw new Error('Loaded ' + name);
  return next(name, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);
