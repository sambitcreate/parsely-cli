import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  DEFAULT_PARSELY_API_URL,
  clearCredentials,
  loadCredentials,
  maskApiKey,
  resolveApiBaseUrl,
  resolveCredentialBaseUrl,
  saveCredentials,
  type CredentialStoreOptions,
} from './services/credentials.js';
import { ParselyClient } from './services/parsely-client.js';
import {
  formatRecipeJson,
  formatRecipeListMarkdown,
  formatRecipeMarkdown,
  fromMcpRecipeDetail,
} from './services/recipe-format.js';
import { resolveAndParseRecipe } from './services/recipe-pipeline.js';
import type { Recipe, scrapeRecipe } from './services/scraper.js';
import { runCookbookCommand } from './cookbook-commands.js';
import { shouldBypassInteractiveTui, type CliCommand } from './utils/cli-args.js';
import { CliError, EXIT_CODES } from './utils/errors.js';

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

function writeOutputContent(
  content: string,
  outputPath: string | undefined,
  cwd: string,
  stdout: Writable,
): string | null {
  if (!outputPath) {
    writeLine(stdout, content);
    return null;
  }

  const resolvedPath = path.resolve(cwd, outputPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
  return resolvedPath;
}

function requireCredentials(
  credentialOptions: CredentialStoreOptions | undefined,
  env: NodeJS.ProcessEnv,
) {
  const creds = loadCredentials({ env, ...credentialOptions });
  if (!creds) {
    throw new CliError(
      'Not logged in to Parsely. Run `parsely login` or set the PARSELY_API_KEY environment variable.',
      EXIT_CODES.auth,
    );
  }
  return creds;
}

export async function runCliCommand(
  command: Exclude<CliCommand, { kind: 'help' | 'version' }>,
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

  if (command.kind === 'login') {
    const baseUrl = resolveApiBaseUrl(command.apiUrl, env);
    const rawKey = await (options.promptForSecret
        ? options.promptForSecret('Enter your Parsely API key (parsely_mcp_v1_...): ')
        : defaultPromptForSecret('Enter your Parsely API key (parsely_mcp_v1_...): ', stdin, stderr, stdinIsTTY));

    if (!rawKey) {
      throw new Error('No API key provided.');
    }

    const client = new ParselyClient({
      apiKey: rawKey,
      baseUrl,
      fetchImpl: options.fetchImpl,
    });

    await client.initialize();
    const connection = await client.checkConnectionStatus();
    const saved = saveCredentials(
      rawKey,
      baseUrl === DEFAULT_PARSELY_API_URL ? undefined : baseUrl,
      credOpts,
    );

    writeLine(
      stdout,
      `Logged in to Parsely (${baseUrl}) — stored in ${saved.storage} (${maskApiKey(rawKey)}). Access: ${connection.access}.`,
    );
    return {};
  }

  if (command.kind === 'logout') {
    const result = clearCredentials(credOpts);
    if (result.keychainFailed) {
      writeLine(
        stderr,
        `${result.removed ? 'Removed the credentials file, but could' : 'Could'} not remove your key from the system keychain, `
        + 'so you may still be logged in. Unlock the keychain and run `parsely logout` again, '
        + 'or set PARSELY_DISABLE_KEYCHAIN=1 if this machine does not have one.',
      );
    } else if (result.removed) {
      writeLine(stdout, 'Logged out of Parsely and removed stored credentials.');
    } else {
      writeLine(stdout, 'No stored Parsely credentials were found.');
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
    const baseUrl = creds
      ? resolveCredentialBaseUrl(creds, command.apiUrl, env)
      : resolveApiBaseUrl(command.apiUrl, env);

    if (!creds) {
      if (command.json) {
        writeLine(stdout, JSON.stringify({
          authenticated: false,
          source: null,
          apiUrl: baseUrl,
        }, null, 2));
      } else {
        writeLine(stdout, `Not logged in (${baseUrl}). Run \`parsely login\` or set PARSELY_API_KEY.`);
      }
      return { exitCode: 1 };
    }

    const client = new ParselyClient({
      apiKey: creds.apiKey,
      baseUrl,
      fetchImpl: options.fetchImpl,
    });
    const connection = await client.checkConnectionStatus();

    if (command.json) {
      writeLine(stdout, JSON.stringify({
        authenticated: true,
        source: creds.source,
        apiUrl: baseUrl,
        maskedKey: maskApiKey(creds.apiKey),
        connection,
      }, null, 2));
    } else {
      writeLine(stdout, `Authenticated: yes (${creds.source})`);
      writeLine(stdout, `API Key:       ${maskApiKey(creds.apiKey)}`);
      writeLine(stdout, `API URL:       ${baseUrl}`);
      writeLine(stdout, `Access:        ${connection.access}`);
    }
    return {};
  }

  if (command.kind === 'list') {
    const creds = requireCredentials(credOpts, env);
    const baseUrl = resolveCredentialBaseUrl(creds, command.apiUrl, env);
    const client = new ParselyClient({
      apiKey: creds.apiKey,
      baseUrl,
      fetchImpl: options.fetchImpl,
    });

    const folderId = command.folder
      ? await client.resolveFolderId(command.folder)
      : undefined;

    const listResult = await client.listRecipes({
      limit: command.limit,
      cursor: command.cursor,
      folderId,
      favoritesOnly: command.favorites,
      pinnedOnly: command.pinned,
    });

    const rendered = command.json
      ? JSON.stringify(listResult, null, 2)
      : formatRecipeListMarkdown(listResult.recipes);

    const writtenPath = writeOutputContent(rendered, command.output, cwd, stdout);
    if (writtenPath) {
      writeLine(stderr, `Wrote ${listResult.recipes.length} recipe(s) to ${writtenPath}`);
    }
    if (!command.json && listResult.hasMore && listResult.nextCursor) {
      writeLine(stderr, `More recipes available. Next page: --cursor '${listResult.nextCursor}'`);
    }
    return {};
  }

  if (command.kind === 'search') {
    const creds = requireCredentials(credOpts, env);
    const baseUrl = resolveCredentialBaseUrl(creds, command.apiUrl, env);
    const client = new ParselyClient({
      apiKey: creds.apiKey,
      baseUrl,
      fetchImpl: options.fetchImpl,
    });

    const searchResult = await client.searchRecipes(command.query, command.limit);

    const rendered = command.json
      ? JSON.stringify(searchResult, null, 2)
      : formatRecipeListMarkdown(searchResult.recipes);

    const writtenPath = writeOutputContent(rendered, command.output, cwd, stdout);
    if (writtenPath) {
      writeLine(stderr, `Wrote ${searchResult.recipes.length} search result(s) to ${writtenPath}`);
    }
    return {};
  }

  if (command.kind === 'get') {
    const creds = requireCredentials(credOpts, env);
    const baseUrl = resolveCredentialBaseUrl(creds, command.apiUrl, env);
    const client = new ParselyClient({
      apiKey: creds.apiKey,
      baseUrl,
      fetchImpl: options.fetchImpl,
    });

    const detail = await client.getRecipe(command.recipeId);
    const recipe = fromMcpRecipeDetail(detail.recipe);
    if (recipe.truncated) {
      writeLine(stderr, 'Warning: This recipe is very long and Parsely shortened it.');
    }

    if (!shouldBypassInteractiveTui(command, { stdoutIsTTY, stdinIsTTY })) {
      return {
        openTui: {
          initialRecipe: recipe,
          initialUrl: recipe.originalUrl,
          apiUrl: command.apiUrl,
        },
      };
    }

    const rendered = command.json
      ? formatRecipeJson(recipe)
      : formatRecipeMarkdown(recipe);

    const writtenPath = writeOutputContent(rendered, command.output, cwd, stdout);
    if (writtenPath) {
      writeLine(stderr, `Wrote recipe to ${writtenPath}`);
    }
    return {};
  }

  if (command.kind !== 'parse') {
    const creds = requireCredentials(credOpts, env);
    const client = new ParselyClient({
      apiKey: creds.apiKey,
      baseUrl: resolveCredentialBaseUrl(creds, command.apiUrl, env),
      fetchImpl: options.fetchImpl,
    });
    await runCookbookCommand(command, client, { stdout, stderr, stdin, stdinIsTTY, cwd });
    return {};
  }

  // Non-interactive `parse` command
  if (command.folder && !command.save) {
    throw new CliError('--folder only applies when saving. Add --save.', EXIT_CODES.usage);
  }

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

  const rendered = command.json
    ? formatRecipeJson(result.recipe)
    : formatRecipeMarkdown(result.recipe);

  const writtenPath = writeOutputContent(rendered, command.output, cwd, stdout);
  if (writtenPath) {
    writeLine(stderr, `Wrote recipe to ${writtenPath}`);
  }

  if (result.saved) {
    const scopeLabel = result.isPrivate ? 'privately to your Parsely cookbook' : 'to your Parsely cookbook';
    const idSuffix = result.recipeId ? ` (${result.recipeId})` : '';
    writeLine(stderr, `Saved ${scopeLabel}${idSuffix}.`);
  }

  if (result.warning) {
    writeLine(stderr, `Warning: ${result.warning}`);
  }

  if (command.save && !result.saved) {
    writeLine(stderr, 'The recipe was parsed but not saved.');
    return { exitCode: 1 };
  }

  return {};
}
