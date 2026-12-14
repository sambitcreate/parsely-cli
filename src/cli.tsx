#!/usr/bin/env node
import { createRequire } from 'node:module';
import { sanitizeTerminalText } from './utils/helpers.js';
import { parseCliArgs, shouldBypassInteractiveTui } from './utils/cli-args.js';
import { runCliCommand } from './cli-commands.js';
import { runCli } from './cli-runtime.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

const HELP_TEXT = `
  Parsely CLI — Multimodal recipe parser & personal cookbook client

  USAGE
    parsely [url|file|-] [options]
    parsely login [api-key] [--api-url <url>]
    parsely logout
    parsely status [--json]
    parsely list [--limit <n>] [--folder <name|id>] [--favorites] [--pinned] [--json|--markdown]
    parsely search <query> [--limit <n>] [--json|--markdown]
    parsely get <recipeId> [--json|--markdown] [--output <file>]

  INPUTS
    url    Public HTTP/HTTPS recipe URL
    file   Local .txt, .md, .html, .json, .pdf, or image (.jpg/.png/.webp/.heic)
    -      Read recipe text/Markdown/HTML from stdin (or pipe directly into parsely)

  OPTIONS
    --save, -s          Save parsed recipe to your Parsely cookbook
                        (local files, images, PDFs, and stdin are always saved privately)
    --folder, -f <ref>  Assign saved recipe to a cookbook folder (name or ID)
    --json              Output full 22-field recipe JSON (bypasses TUI)
    --markdown, --md    Output formatted Markdown (bypasses TUI)
    --output, -o <path> Write JSON or Markdown output to a file (bypasses TUI)
    --api-url <url>     Override Parsely API base URL (default: https://parsely.us)
    --help, -h          Show this help message
    --version, -v       Show CLI version

  AUTHENTICATION
    Run \`parsely login\` to store a personal Parsely API key (parsely_mcp_v1_...),
    or set the PARSELY_API_KEY environment variable.
    Unauthenticated public URLs fall back to local structured HTML/JSON-LD extraction,
    then to OpenAI when OPENAI_API_KEY is set (or stored in ~/.config/parsely/.env).

  TUI SHORTCUTS
    s       Save displayed recipe to your Parsely cookbook
    c       Copy recipe as Markdown to clipboard
    e       Export recipe as a Markdown file in the current directory
    n       Parse another recipe
    ctrl+t  Toggle light/dark theme
    q/esc   Quit
`;

async function main() {
  const command = parseCliArgs(process.argv.slice(2));

  if (command.kind === 'help') {
    console.log(HELP_TEXT);
    return;
  }

  if (command.kind === 'version') {
    console.log(`parsely-cli v${version}`);
    return;
  }

  const stdoutIsTTY = process.stdout.isTTY === true;
  const stdinIsTTY = process.stdin.isTTY === true;

  if (command.kind === 'get' && !shouldBypassInteractiveTui(command, { stdoutIsTTY, stdinIsTTY })) {
    const result = await runCliCommand(command, { stdoutIsTTY, stdinIsTTY });
    if (result.openTui) {
      await runCli(result.openTui.initialUrl, {
        initialRecipe: result.openTui.initialRecipe,
        apiUrl: result.openTui.apiUrl,
      });
    }
    return;
  }

  if (shouldBypassInteractiveTui(command, { stdoutIsTTY, stdinIsTTY })) {
    await runCliCommand(command, { stdoutIsTTY, stdinIsTTY });
    return;
  }

  if (command.kind === 'parse') {
    await runCli(command.input, {
      apiUrl: command.apiUrl,
      folder: command.folder,
    });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? sanitizeTerminalText(error.message) : 'Unexpected error');
  process.exit(1);
});
