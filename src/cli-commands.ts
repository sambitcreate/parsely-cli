import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  clearCredentials,
  loadCredentials,
  maskApiKey,
  resolveApiBaseUrl,
  resolveCredentialBaseUrl,
  type CredentialStoreOptions,
} from './services/credentials.js';
import { connect, readAccess, signIn, type KeyAccess } from './services/account.js';
import { ParselyClient } from './services/parsely-client.js';
import { formatRecipeListMarkdown, formatRecipeMarkdown, fromMcpRecipeDetail } from './services/recipe-format.js';
import { cookbookRecipeJson, cookbookSummaryJson, readRecipeJson } from './services/recipe-json.js';
import type { Recipe, scrapeRecipe } from './services/scraper.js';
import { shouldBypassInteractiveTui, type CliCommand } from './utils/cli-args.js';
import { CliError, EXIT_CODES, notSignedIn } from './utils/errors.js';
import { resolveUserPath } from './utils/input.js';
import { apiKeysPageUrl, openInBrowser } from './utils/open-url.js';

export interface CliCommandExecutionOptions {
  stdout?: Writable;
  stderr?: Writable;
  stdin?: Readable;
  stdoutIsTTY?: boolean;
  stdinIsTTY?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  credentialOptions?: CredentialStoreOptions;
  fetchImpl?: typeof fetch;
  scrapeLocalUrl?: typeof scrapeRecipe;
  promptForSecret?: (promptText: string) => Promise<string>;
  openUrl?: (url: string) => Promise<boolean>;
}

export interface CliCommandResult {
  /** Set when the command reported its outcome but should not exit 0. */
  exitCode?: number;
  openTui?: {
    initialRecipe?: Recipe;
    initialUrl?: string;
    apiUrl?: string;
  };
}

function writeLine(stream: Writable, text: string): void {
  stream.write(text.endsWith('\n') ? text : `${text}\n`);
}

async function defaultPromptForSecret(
  promptText: string,
  stdin: Readable,
  stderr: Writable,
  stdinIsTTY: boolean,
): Promise<string> {
  if (!stdinIsTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    }
    return Buffer.concat(chunks).toString('utf8').trim();
  }

  stderr.write(promptText);
  const ttyStdin = stdin as NodeJS.ReadStream;
  const wasRaw = ttyStdin.isRaw ?? false;
  ttyStdin.setRawMode?.(true);
  ttyStdin.resume();

  return new Promise<string>((resolve, reject) => {
    let buffer = '';

    const cleanup = () => {
      ttyStdin.off('data', onData);
      ttyStdin.setRawMode?.(wasRaw);
      ttyStdin.pause();
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          stderr.write('\n');
          reject(new Error('Login cancelled.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stderr.write('\n');
          resolve(buffer.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          buffer = buffer.slice(0, -1);
          continue;
        }
        if (ch >= ' ') {
          buffer += ch;
        }
      }
    };

    ttyStdin.on('data', onData);
  });
}

/** Prints the result, or writes it to a file and returns where. */
function writeOutput(content: string, outputPath: string | undefined, cwd: string, stdout: Writable): string | null {
  if (!outputPath || outputPath === '-') {
    writeLine(stdout, content);
    return null;
  }

  const resolvedPath = resolveUserPath(outputPath, cwd);
  try {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
  } catch (error) {
    throw new Error(`Could not write ${resolvedPath}: ${(error as Error).message}`);
  }
  return resolvedPath;
}

const toJson = (value: unknown) => JSON.stringify(value, null, 2);

function describeAccess({ readOnly, expiresAt }: KeyAccess): string[] {
  const days = expiresAt && Math.ceil((expiresAt.getTime() - Date.now()) / 86_400_000);
  const date = expiresAt?.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  return [
    `Access:  ${readOnly ? 'read only. To save recipes, sign in with a key that has Full access.' : 'full'}`,
    ...(days === undefined ? [] : [`Expires: ${date} (in ${days} day${days === 1 ? '' : 's'})`]),
  ];
}

export async function runCliCommand(
  command: Exclude<CliCommand, { kind: 'help' | 'version' | 'guide' }>,
  options: CliCommandExecutionOptions = {},
): Promise<CliCommandResult> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const stdin = options.stdin ?? process.stdin;
  const stdoutIsTTY = options.stdoutIsTTY ?? (process.stdout.isTTY === true);
  const stdinIsTTY = options.stdinIsTTY ?? (process.stdin.isTTY === true);
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const credOpts: CredentialStoreOptions = { env, ...options.credentialOptions };
  const requireClient = (apiUrl: string | undefined): ParselyClient => {
    const client = connect({ apiUrl, credentialOptions: credOpts, fetchImpl: options.fetchImpl });
    if (!client) throw notSignedIn();
    return client;
  };

  if (command.kind === 'login') {
    const baseUrl = resolveApiBaseUrl(command.apiUrl, env);
    const keysPage = apiKeysPageUrl(baseUrl);
    if (stdinIsTTY) {
      writeLine(stderr, [
        `Signing in to ${baseUrl}, which will receive the key.`,
        command.browser
          ? `Opening the API keys page. If it does not open, go to ${keysPage}`
          : `Create an API key at ${keysPage}`,
        'Choose Full access, so Parsely can save recipes. Then copy the key.',
      ].join('\n'));
      // The link is on the screen, so it does not matter whether this works.
      if (command.browser) void (options.openUrl ?? openInBrowser)(keysPage).catch(() => undefined);
    }
    const promptText = `Paste your API key for ${new URL(baseUrl).host}: `;
    const rawKey = await (options.promptForSecret?.(promptText) ?? defaultPromptForSecret(promptText, stdin, stderr, stdinIsTTY));

    if (!rawKey) {
      throw new CliError(`No API key provided. Create one at ${keysPage}`, EXIT_CODES.usage);
    }

    const { saved, ...access } = await signIn(rawKey, {
      baseUrl,
      credentialOptions: credOpts,
      fetchImpl: options.fetchImpl,
    });

    writeLine(stdout, [
      `Signed in to Parsely (${baseUrl}). The key ${maskApiKey(rawKey)} is stored in ${
        saved.storage === 'keychain' ? 'the system keychain' : saved.filePath}.`,
      ...describeAccess(access),
    ].join('\n'));
    return {};
  }

  if (command.kind === 'logout') {
    const result = clearCredentials(credOpts);
    if (result.keychainFailed) {
      writeLine(
        stderr,
        `${result.removed ? 'Removed the credentials file, but could' : 'Could'} not remove your key from the system keychain, `
        + 'so you may still be signed in. Unlock the keychain and run `parsely logout` again, '
        + 'or set PARSELY_DISABLE_KEYCHAIN=1 if this machine does not have one.',
      );
    } else if (result.removed) {
      writeLine(stdout, 'Signed out of Parsely. The key was removed from this computer.');
    } else {
      writeLine(stdout, 'You were not signed in. No stored key was found.');
    }
    if (env.PARSELY_API_KEY?.trim()) {
      writeLine(
        stderr,
        'Note: PARSELY_API_KEY is still set in your shell environment and will continue to authenticate requests until unset.',
      );
    }
    return result.keychainFailed ? { exitCode: EXIT_CODES.error } : {};
  }

  if (command.kind === 'status') {
    const creds = loadCredentials(credOpts);
    if (!creds) {
      const apiUrl = resolveApiBaseUrl(command.apiUrl, env);
      writeLine(stdout, command.json
        ? toJson({ authenticated: false, source: null, apiUrl, maskedKey: null, access: null, expiresAt: null })
        : `Not signed in (${apiUrl}). Run \`parsely login\` or set PARSELY_API_KEY.`);
      return { exitCode: EXIT_CODES.error };
    }

    const apiUrl = resolveCredentialBaseUrl(creds, command.apiUrl, env);
    const access = readAccess(
      await new ParselyClient({ apiKey: creds.apiKey, baseUrl: apiUrl, fetchImpl: options.fetchImpl }).checkConnectionStatus(),
    );
    const maskedKey = maskApiKey(creds.apiKey);
    writeLine(stdout, command.json
      ? toJson({
          authenticated: true,
          source: creds.source,
          apiUrl,
          maskedKey,
          access: access.readOnly ? 'read_only' : 'full',
          expiresAt: access.expiresAt?.toISOString() ?? null,
        })
      : [
          `Signed in to Parsely (${apiUrl})`,
          `Key:     ${maskedKey}, from ${{ env: 'PARSELY_API_KEY', keychain: 'the system keychain', file: 'the credentials file' }[creds.source]}`,
          ...describeAccess(access),
        ].join('\n'));
    return {};
  }

  if (command.kind === 'list') {
    const client = requireClient(command.apiUrl);
    const folderId = command.folder ? await client.resolveFolderId(command.folder) : undefined;
    const { recipes, nextCursor, hasMore } = await client.listRecipes({
      limit: command.limit,
      cursor: command.cursor,
      folderId,
      favoritesOnly: command.favorites,
      pinnedOnly: command.pinned,
    });

    const writtenPath = writeOutput(command.json
      ? toJson({ recipes: recipes.map(cookbookSummaryJson), hasMore, nextCursor })
      : formatRecipeListMarkdown(recipes), command.output, cwd, stdout);
    if (writtenPath) writeLine(stderr, `Wrote ${recipes.length} recipe(s) to ${writtenPath}`);
    if (!command.json && hasMore && nextCursor) {
      writeLine(stderr, `More recipes available. Next page: --cursor '${nextCursor}'`);
    }
    return {};
  }

  if (command.kind === 'search') {
    const { recipes } = await requireClient(command.apiUrl).searchRecipes(command.query, command.limit);
    // Parsely takes the 20 best matches for any of the words, and then drops those without all of them.
    const severalWords = (command.query.match(/[\p{L}\p{N}]+/gu) ?? []).length > 1;
    const mayHaveMore = recipes.length >= command.limit || severalWords;

    const writtenPath = writeOutput(command.json
      ? toJson({ query: command.query, recipes: recipes.map(cookbookSummaryJson), mayHaveMore })
      : formatRecipeListMarkdown(recipes), command.output, cwd, stdout);
    if (writtenPath) writeLine(stderr, `Wrote ${recipes.length} recipe(s) to ${writtenPath}`);
    if (!command.json && mayHaveMore) {
      writeLine(stderr, 'There may be more matches. Another or a more distinctive word can find them.');
    }
    return {};
  }

  if (command.kind === 'get') {
    const { recipe: detail } = await requireClient(command.apiUrl).getRecipe(command.recipeId);
    if (!shouldBypassInteractiveTui(command, { stdoutIsTTY, stdinIsTTY, env })) {
      const initialRecipe = fromMcpRecipeDetail(detail);
      return { openTui: { initialRecipe, initialUrl: initialRecipe.originalUrl, apiUrl: command.apiUrl } };
    }

    const warnings = detail.truncated ? ['This recipe is very long and Parsely shortened it.'] : [];
    const writtenPath = writeOutput(command.json
      ? toJson(cookbookRecipeJson(detail, { warnings }))
      : formatRecipeMarkdown(fromMcpRecipeDetail(detail)), command.output, cwd, stdout);
    if (writtenPath) writeLine(stderr, `Wrote recipe to ${writtenPath}`);
    for (const warning of warnings) writeLine(stderr, warning);
    return {};
  }

  if (command.kind !== 'parse') {
    const client = requireClient(command.apiUrl);
    const { runCookbookCommand } = await import('./cookbook-commands.js');
    await runCookbookCommand(command, client, { stdout, stderr, stdin, stdinIsTTY, cwd });
    return {};
  }

  const { resolveAndParseRecipe } = await import('./services/recipe-pipeline.js');
  const result = await resolveAndParseRecipe(command.input, {
    save: command.save,
    folder: command.folder,
    apiUrl: command.apiUrl,
    cwd,
    stdin,
    stdinIsTTY,
    credentialOptions: credOpts,
    fetchImpl: options.fetchImpl,
    scrapeLocalUrl: options.scrapeLocalUrl,
  });

  const warnings = result.warning ? [result.warning] : [];
  if (command.save && !result.saved && warnings.length === 0) {
    warnings.push('Not saved. You are not signed in. After `parsely login`, recipes are saved automatically.');
  }
  const saved = result.saved ? `Saved to your cookbook${result.recipeId ? ` (${result.recipeId})` : ''}.` : undefined;

  let writtenPath: string | null;
  try {
    writtenPath = writeOutput(command.json
      ? toJson(readRecipeJson(result.recipe, warnings))
      : formatRecipeMarkdown(result.recipe), command.output, cwd, stdout);
  } catch (error) {
    throw saved ? new Error(`${saved} ${(error as Error).message}`) : error;
  }
  if (writtenPath) writeLine(stderr, `Wrote recipe to ${writtenPath}`);
  for (const line of [saved, ...warnings]) {
    if (line) writeLine(stderr, line);
  }
  return {};
}
