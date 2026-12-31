#!/usr/bin/env node
import { createRequire } from 'node:module';
import { helpText } from './help.js';
import { parseCliArgs, shouldBypassInteractiveTui } from './utils/cli-args.js';
import { describeError } from './utils/errors.js';

const args = process.argv.slice(2);

async function main() {
  const command = parseCliArgs(args);

  if (command.kind === 'help') {
    console.log(helpText(command.topic));
    return;
  }

  if (command.kind === 'version') {
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
    console.log(`parsely-cli v${version}`);
    return;
  }

  if (command.kind === 'guide') {
    const { GUIDE } = await import('./guide.js');
    console.log(GUIDE);
    return;
  }

  const terminal = { stdoutIsTTY: process.stdout.isTTY === true, stdinIsTTY: process.stdin.isTTY === true };
  const printsOnly = shouldBypassInteractiveTui(command, { ...terminal, env: process.env });

  if (command.kind === 'parse' && !printsOnly) {
    const { runCli } = await import('./cli-runtime.js');
    await runCli(command.input, { apiUrl: command.apiUrl, save: command.save });
    return;
  }

  if (printsOnly) {
    // Puppeteer listens to these signals too, which would otherwise keep the command running without Chrome.
    process.once('SIGTERM', () => process.exit(143));
    process.once('SIGHUP', () => process.exit(129));
  }
  const { runCliCommand } = await import('./cli-commands.js');
  const { exitCode, openTui } = await runCliCommand(command, terminal);
  if (openTui) {
    const { runCli } = await import('./cli-runtime.js');
    await runCli(openTui.initialUrl, { initialRecipe: openTui.initialRecipe, apiUrl: openTui.apiUrl });
  }
  if (exitCode) process.exitCode = exitCode;
}

// `parsely list | head -1` closes the pipe early; that is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

main().catch((error) => {
  const problem = describeError(error);
  // Also for a command line that could not be read.
  const wantsJson = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined).includes('--json');
  console.error(wantsJson ? JSON.stringify({ error: problem }) : problem.message);
  process.exit(problem.exitCode);
});
