#!/usr/bin/env node
import { createRequire } from 'node:module';
import { sanitizeTerminalText } from './utils/helpers.js';
import { parseCliArgs, shouldBypassInteractiveTui } from './utils/cli-args.js';
import { exitCodeForError } from './utils/errors.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

const HELP_TEXT = `
  Parsely CLI — Multimodal recipe parser & personal cookbook client

  USAGE
    parsely [url|file|-] [options]
    parsely login [--api-url <url>]
    parsely logout
    parsely status [--json]
    parsely list [--folder <name|id> | --favorites | --pinned] [--limit <n>] [--cursor <c>] [--json|--markdown]
    parsely search <query> [--limit <n>] [--json|--markdown]
    parsely get <recipeId> [--json|--markdown] [--output <file>]
    parsely create --title <t> --ingredient <line>... --step <line>... [--folder <name|id>] [--json]
    parsely edit <recipeId> [fields] [--input <file|->] [--revision <r>] [--json]
    parsely move <recipeId> (--folder <name|id> | --no-folder) [--json]
    parsely remove <recipeId> [--yes] [--json]
    parsely folders [--json]
    parsely folders create <name> | rename <name|id> <new name> | delete <name|id> [--yes] [--json]

  INPUTS
    url    Public HTTP/HTTPS recipe URL
    file   Local .txt, .md, .html, .json, .pdf, or image (.jpg/.png/.webp/.heic)
    -      Read recipe text/Markdown/HTML from stdin (or pipe directly into parsely)

  OPTIONS
    --save, -s          Save parsed recipe to your Parsely cookbook
                        (recipes from files, images, PDFs, and stdin stay private to you)
    --folder, -f <ref>  With --save, \`create\`, or \`move\`: put the recipe in this folder
                        (name or ID)
    --json              Output JSON (bypasses TUI). Every command except \`login\` and \`logout\`
    --markdown, --md    Output formatted Markdown (bypasses TUI)
    --output, -o <path> Write JSON or Markdown output to a file (bypasses TUI)
    --limit <n>         Results per page, 1 to 20
    --cursor <c>        Next page of \`list\`, from nextCursor in its JSON output
    --yes, -y           Skip the question before \`remove\` and \`folders delete\`
                        (required when stdin is not a terminal)
    --api-url <url>     Override Parsely API base URL (default: https://parsely.us).
                        Every command except \`logout\`
    --help, -h          Show this help message and ignore other arguments
    --version, -v       Show CLI version and ignore other arguments
    An option a command does not use is an error. Write a value that starts with
    a dash after an equals sign: --title=-30-

  RECIPE FIELDS (edit and create)
    --title, --description, --servings <n>
    --ingredient <line>, --step <line>   Repeat once per line, in order. In \`edit\` they replace
                                         the whole list and need --revision, from \`get --json\`
    edit only:   --notes, --personal-notes
    create only: --prep-time, --cook-time, --total-time <minutes>, --tag <tag>, --source-notes
    --input <file|->    Read the fields as a JSON object: title, description, servings,
                        ingredients, instructions (lists of strings), and for edit: notes,
                        personalNotes, expectedRevision; for create: prepTimeMinutes,
                        cookTimeMinutes, totalTimeMinutes, tags, sourceNotes, folderId.
                        Flags win over the file.

  AUTHENTICATION
    Run \`parsely login\` and paste a personal Parsely API key (parsely_mcp_v1_...),
    pipe the key in on stdin, or set the PARSELY_API_KEY environment variable.
    A stored key is only sent to the server you logged in to.

  READING LINKS
    This computer reads the page: from a plain download, or with Chrome when that is not
    enough. If it finds no complete recipe and you are logged in, Parsely reads the link.

  EXIT CODES
    0  Success
    1  Error, cancelled, \`status\` while logged out, or recipe not saved (--save)
    2  Invalid command or options, or --yes is needed
    3  Not logged in, or the key is malformed, rejected, read-only, or for another server
    4  Recipe or folder not found
    5  Conflict: the recipe changed since you read it, or the folder name is taken
    6  Temporary, try again later: a limit was reached, or a site or Parsely did not answer
    Results go to stdout; messages and errors go to stderr.

  TUI SHORTCUTS
    Start screen: paste a link or a file path, or type to search your cookbook.
    up/down Choose a recipe, or scroll the open one
    enter   Open, get, or sign in, as the screen says
    ctrl+l  Sign in with a Parsely API key
    esc     Clear what you typed, or go back
    s       Save the open recipe to your Parsely cookbook
    c       Copy it as Markdown to the clipboard
    e       Export it as a Markdown file in the current directory
    n       Get another recipe
    q       Quit from the recipe
    ctrl+t  Switch between light and dark
    ctrl+c  Quit from anywhere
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

  const { runCliCommand } = await import('./cli-commands.js');
  const stdoutIsTTY = process.stdout.isTTY === true;
  const stdinIsTTY = process.stdin.isTTY === true;

  if (command.kind === 'get' && !shouldBypassInteractiveTui(command, { stdoutIsTTY, stdinIsTTY })) {
    const result = await runCliCommand(command, { stdoutIsTTY, stdinIsTTY });
    if (result.openTui) {
      const { runCli } = await import('./cli-runtime.js');
      await runCli(result.openTui.initialUrl, {
        initialRecipe: result.openTui.initialRecipe,
        apiUrl: result.openTui.apiUrl,
      });
    }
    return;
  }

  if (shouldBypassInteractiveTui(command, { stdoutIsTTY, stdinIsTTY })) {
    // Puppeteer listens to these signals too, which would otherwise keep the command running without Chrome.
    process.once('SIGTERM', () => process.exit(143));
    process.once('SIGHUP', () => process.exit(129));
    const result = await runCliCommand(command, { stdoutIsTTY, stdinIsTTY });
    if (result.exitCode) process.exitCode = result.exitCode;
    return;
  }

  if (command.kind === 'parse') {
    const { runCli } = await import('./cli-runtime.js');
    await runCli(command.input, {
      apiUrl: command.apiUrl,
      folder: command.folder,
    });
  }
}

// `parsely list | head -1` closes the pipe early; that is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

main().catch((error) => {
  console.error(error instanceof Error ? sanitizeTerminalText(error.message) : 'Unexpected error');
  process.exit(exitCodeForError(error));
});
