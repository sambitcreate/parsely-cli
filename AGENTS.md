# Working on Parsely CLI

For people and coding agents who change this code. How to use the program is in [README.md](README.md), `parsely help` and `parsely guide`.

## What it is for

Scripts and AI agents come first. The full-screen app is an extra. So exit codes, JSON fields and error codes are a contract: changing one is a breaking change, and belongs in `CHANGELOG.md`.

TypeScript as ES modules, Node.js 22.12 or later, Ink 5 and React 18 for the app, `puppeteer-core` with the Chrome that is installed, and `cheerio` to read pages. CI uses npm and `package-lock.json`.

## Never use a real account

Tests and manual runs must not reach parsely.us, the system keychain or `~/.config/parsely`. A stored key belongs to a person, and saving is automatic.

- `npm test` loads `test/support/isolate.mjs` first, which takes care of this. Run single files the same way:

  ```bash
  npx tsx --import ./test/support/isolate.mjs --test test/cli-args.test.ts
  ```

- Before you run the CLI by hand, set all of these. Nothing listens on port 9, so only reading links works:

  ```bash
  unset PARSELY_API_KEY
  export PARSELY_DISABLE_KEYCHAIN=1 XDG_CONFIG_HOME="$(mktemp -d)" PARSELY_API_URL=http://127.0.0.1:9
  ```

- To try the commands that need an account, start the pretend server of the tests. It keeps a cookbook in memory, and prints its address and a key for `PARSELY_API_URL` and `PARSELY_API_KEY`:

  ```bash
  npx tsx -e "import('./test/support/fake-mcp-server.ts').then(async ({ startFakeMcpServer }) => {
    const apiKey = 'parsely_mcp_v1_' + 'a'.repeat(16) + '_' + 'b'.repeat(43);
    const server = await startFakeMcpServer({ apiKey });
    server.addRecipe({ title: 'Soup' });
    console.log(server.baseUrl, apiKey);
  })"
  ```

- In the app, `c` overwrites the clipboard, and signing in opens the browser. Put scripts named `pbcopy` and `open` first on `PATH` when that would disturb someone.
- Do not make tests depend on real websites. `test/support/fake-site.ts` serves pages under a public name.

## How a recipe is read and saved

`resolveAndParseRecipe` in `src/services/recipe-pipeline.ts` decides all of this, for the commands and the app:

1. `scraper.ts` downloads the page, and opens it in Chrome only when the download has no complete recipe. Files with HTML or JSON are read here too.
2. A recipe is complete with at least one ingredient and one step.
3. Complete and signed in: the recipe itself is uploaded as a small web page (`recipe-page.ts`), so that Parsely saves what the person sees. The save is a private copy.
4. Not complete and signed in: Parsely's server reads the link or the file, and saves it if it can.
5. Signed out: only step 1. An incomplete recipe is returned with a warning, and is never saved.

`save` is `'auto'` (save, and only warn when that fails), `true` (`--save`, `--folder`: fail) or `false` (`--no-save`). Invalid links and private addresses are never passed on to Parsely.

When an answer got lost, the recipe may be saved. `mayBeSaved` knows these cases. Never report them as "not saved".

## Where things are

| File in `src/` | What it does |
| --- | --- |
| `cli.tsx` | Entry. Chooses between a command and the app, and prints errors |
| `help.ts` | The table of all commands. The help, the usage lines and the options that the parser accepts come from it |
| `guide.ts` | The text of `parsely guide` |
| `utils/cli-args.ts` | Reads the command line. Every mistake is a usage error |
| `utils/errors.ts` | Exit codes, error codes, and the JSON form of an error |
| `cli-commands.ts` | `login`, `logout`, `status`, `list`, `search`, `get`, and reading a recipe |
| `cookbook-commands.ts` | `create`, `edit`, `favorite`, `pin`, `move`, `remove`, `folders` |
| `services/recipe-pipeline.ts` | Reads and saves, as described above |
| `services/scraper.ts` | Download, Chrome, and the reason when neither works |
| `services/page-reader.ts` | Runs `page-recipe.ts` on a thread of its own, so a time limit can stop it |
| `services/page-recipe.ts` | Finds the recipe in the HTML of a page |
| `services/recipe-page.ts` | The small web page that is uploaded |
| `services/recipe-json.ts` | The one JSON form of a recipe |
| `services/recipe-format.ts` | Conversion from Parsely's answers, Markdown, clipboard, export |
| `services/parsely-client.ts` | All requests to Parsely |
| `services/credentials.ts`, `account.ts` | Where the key is kept, which server may get it, signing in |
| `utils/ssrf.ts`, `browser-proxy.ts` | Keep pages away from private addresses, in downloads and in Chrome |
| `utils/helpers.ts` | Links, times, and removing dangerous characters from text |
| `utils/input.ts` | Tells links, files and stdin apart, with the size limits |
| `cli-runtime.ts` | The terminal while the app is open: alternate screen, cleanup, waiting for saves |
| `app.tsx` | The app: which screen is shown, the open recipe, and its save |
| `components/` | One file for each screen |
| `ui/`, `theme.ts` | The grid that screens draw on, shared parts, and colors |
| `utils/terminal.ts` | What the terminal can do, splitting keys, and drawing frames |

## Rules for commands

- Results go to stdout. Everything else goes to stderr. When a command fails, stdout stays empty.
- With `--json`, print one JSON value, and never ask a question.
- Print recipes only through `recipe-json.ts`. What is not known is `null`, not `0` or a guess. `create --input` and `edit --input` must accept what `get --json` prints.
- Use exit code 6 only when the same command can work later.
- Text from pages and from Parsely is not trusted. It goes through `sanitizeTerminalText`, and through `plain` in Markdown.
- A new command or option starts in `help.ts`. Add new commands to `guide.ts` as well, which must stay under 80 lines.
- Commands that only talk to Parsely must not load Ink, React, Puppeteer or Cheerio, so that they start fast. `status`, `list`, `search` and `get` do not load Zod either. Import those packages where they are used.

## Rules for the network

- Every request to a page goes through `ssrf.ts`, and every start of Chrome uses the options of `browser-proxy.ts`. Both check the address and then connect to exactly that address.
- A stored key is only sent to the server it was made for. Requests with a key do not follow redirects.
- Requests that change the cookbook are never repeated automatically. Reading and saving a link can be, because Parsely updates the copy it has.
- The server limits requests per hour. The app loads the recent recipes once and after a save, and searches after a pause in typing.

## Rules for the app

- The screens are `idle`, `sign-in`, `scraping`, `display` and `error`. `Esc` goes back.
- Each screen has a `draw…` function that returns a `Canvas`, and a component that handles keys with `useScreenKeys`. Ink 5 boxes have no background, so nothing is laid out with `<Box>`. A new screen also goes in the size test in `test/ui-layout.test.ts`.
- Name a color by its role in `theme.ts`. The colors are those of the Parsely web app. Keep the screens calm and the boxes straight-edged.
- Everything must fit or scroll at any size, also with wide characters. What does not fit is left out, least important first.
- Ink clears the whole terminal when its output fills the screen. `createFrameWriter` prevents that and draws each frame over the last one. Changes there need a check in a real terminal.
- Terminal features are switched on only for terminals that are known to support them, and never by default in tmux or screen.
- An API key is always masked, and never searched for.
- A save that has started goes on when the person leaves the recipe or quits.

## Tests

```bash
npm run typecheck
npm test
npm run build
```

Run all three before you finish. Tests use Node's test runner. They check what a person or a script notices, not how the code is arranged. Most run the real code against `test/support/fake-mcp-server.ts`, which has the input rules and error texts of the real server.

The terminal tests need `python3`, and two tests open a real Chrome. They are skipped where those are missing. For changes to React code, also run `npx -y react-doctor@latest . --verbose --diff`.

When behavior changes, update `help.ts`, `guide.ts`, `README.md` and `CHANGELOG.md` with it. This repository is public: no names of users, no local paths, and no keys.

## Release

Set the version in `package.json` and `package-lock.json`, and date the entry in `CHANGELOG.md`. `npm publish` builds first. `npm pack --dry-run` shows what would be published.
