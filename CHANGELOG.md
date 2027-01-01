# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.0.0] - 2026-12-30

Made for scripts and AI agents first. Reading a recipe now also saves it, all commands print a recipe in the same form, and errors can be read by a program. There is no compatibility with the old names, so check your scripts against the tables below.

### Breaking changes

- **Reading saves.** When you are signed in, `parsely <link|file>` and the app save every recipe that has at least one ingredient and one step. Pass `--no-save` to only read. A link is saved as your private copy, as this computer read it.
- **This computer reads links, and HTML and JSON files, first**, also when you are signed in. Parsely's server reads them only when this computer finds no complete recipe.
- **The OpenAI key is gone.** `OPENAI_API_KEY`, `PARSELY_OPENAI_MODEL`, and `~/.config/parsely/.env` are no longer read. Sign in, and Parsely reads the pages that this computer cannot.
- **`--save` fails when it cannot save.** It prints no recipe then, and the exit code says why.

#### Commands and options

| Before | Now |
| --- | --- |
| `parsely <link> --json` only reads | Also saves when signed in. Add `--no-save` to only read |
| `--save --folder <name>` | `--folder <name>` is enough |
| `parsely <link> --folder <name>` in a terminal opens the app | Saves the recipe and prints it |
| `cat notes.txt \| parsely` | `cat notes.txt \| parsely -` |
| `remove --json` and `folders delete --json` ask first in a terminal | They never ask, and need `--yes` |
| `--output recipe.json` writes Markdown | Writes JSON. Add `--markdown` for Markdown |
| `--output -` writes a file with the name `-` | Prints to stdout |
| `--json --markdown` prints JSON | An error |
| A word that is not a command is read as a website | An error, which suggests a command when one is close |
| `search` gives 10 recipes | Gives 20. `--limit` changes it |
| With `CI` set, a terminal opens the app | Prints the recipe |
| With `--json`, errors are text | Errors are one line of JSON on stderr |
| `Warning: ...` on stderr | The same place, without the word `Warning:` |

Messages also changed: "logged in" is now "signed in". Use exit codes and `--json`, not the text.

#### JSON of a recipe

This is what reading a link or a file, `get`, `create`, and `edit` print.

| Before | Now |
| --- | --- |
| `id` | `recipeId` |
| `recipeId` of a recipe that was not saved | `null` |
| `prepTime`, `cookTime`, `totalTime` | `prepTimeMinutes`, `cookTimeMinutes`, `totalTimeMinutes` |
| `0` for a time that is not known | `null` |
| `originalUrl` | `sourceUrl`, and `null` for a file |
| `ingredients[].id`, `instructions[].id`, `instructions[].step` | Removed. The order of the list counts |
| `ingredients[].checked` is always `false` | The real value in the cookbook, and `null` for a recipe that was just read |
| `ingredientSections`, `instructionSections` | Removed. Every line has its `section` |
| `tags: null` | `tags: []` |
| `createdAt` is the current time for a recipe that was just read | `null` |
| `isPrivate` of a recipe that was not saved | `null` |
| `source` | Removed |
| | New: `isFavorite`, `isPinned`, `selectedServings`, `updatedAt`, `difficulty`, `warnings`. `edit` adds `changed` |

#### Other JSON

| Before | Now |
| --- | --- |
| `expectedRevision` in `edit --input` | `revision`, as `get --json` prints it |
| `tool`, `contentTrust` in every answer about the cookbook | Removed |
| `createdAt`, `updatedAt` in `list`, `search`, and `folders` in milliseconds | Times such as `2026-12-30T12:00:00.000Z` |
| `search` | New: `mayHaveMore` |
| `selectedServings`, `checkedIngredientIds`, `checkedInstructionIds`, `cookModeStepIndex` in `move` | Removed |
| `status`: `connection.access` is `cookbook-read-write` or `cookbook-read` | `access` is `full` or `read_only`, and `null` when signed out |
| `status`: `connection.expiresAt` in milliseconds | `expiresAt` as a time, or `null` |
| `status`: `connection.authenticated`, `connection.credential` | Removed. `authenticated` stays |

Rows of `list` and `search` have only these fields: `recipeId`, `title`, `description`, `totalTimeMinutes`, `tags`, `folderId`, `isFavorite`, `isPinned`, `selectedServings`, `imageUrl`, `createdAt`, `updatedAt`.

#### Exit codes

| What happened | Before | Now |
| --- | --- | --- |
| A limit was reached, or a site or Parsely did not answer | 1 | 6 |
| `get`, `move`, or `remove` with an ID in the wrong form | 1 | 4 |
| No link, nothing on stdin, or no key at `login` | 1 | 2 |
| A `--input` file that cannot be read, or an invalid `PARSELY_API_URL` | 1 | 2 |
| Two of `--folder`, `--favorites`, and `--pinned` | 1 | 2 |
| `--json` together with `--markdown` | 0 | 2 |
| A page with only a title or a description | 0 | 1 |
| Stopped with `SIGTERM` | Did not always stop | 143 |

### Added
- `parsely guide`, a short guide for scripts and AI agents.
- `parsely help <command>`, and suggestions for mistyped commands.
- `parsely favorite <id>` and `parsely pin <id>`. `--off` takes the mark away.
- JSON errors with a stable `code`, and `retryAfterSeconds` when Parsely says how long to wait.
- `create --input` and `edit --input` accept what `get --json` prints. `edit` sends only what you changed.
- `login` opens the page where you create an API key. `--no-browser` only prints its address. `login` and `status` say what the key can do and when it expires.
- A link on stdin is read as a link.
- Recipes read on this computer have tags, rating, review count, notes, and serving size. Recipe data in the attributes of a page is read too.
- In the app: signing in from an open recipe, which is then saved, files dropped on the window, and links with text around them.
- `NO_COLOR` turns off all color.
- HTML and JSON files can be up to 5 MB.

### Changed
- Links are downloaded first, and Chrome is opened only when that gives no complete recipe. Many pages can now be read without Chrome, and faster.
- Short and redirected links are saved under the address of the recipe page.
- The app shows a recipe as soon as it is read, says whether it is saved, and finishes a running save when you quit.
- Short waits of up to 10 seconds are waited out once, except for commands that change the cookbook.
- "1 loaf, 10 servings" counts as 10 servings, and "2 dozen" as 24.
- Step numbers such as "Step 1" are left out of the text of steps, and step headings are kept.

### Fixed
- Errors say what went wrong with a page: it does not exist, the site refused this computer, it was too slow, or it holds no recipe.
- A save whose answer got lost says "This may not be saved" instead of claiming that it failed.
- Chrome no longer keeps running when Parsely is stopped, and dialogs or endless scripts on a page no longer block it.
- Sites without HTTPS open in Chrome.
- Older pages that are not in UTF-8 keep characters such as ½ and ñ.
- Nested steps, step headings, and more ways to write times and servings are read.
- `edit` warns when a changed line lost its section.
- Keys that arrive together, such as from a held arrow key or the mouse wheel, all count.

### Security
- An argument that contains an API key is refused without printing it.
- Hidden characters and characters that reorder text are removed from recipe text, and control characters in links are encoded.
- Markdown output escapes HTML, links, and images that come from a page.
- Pages are read on a separate thread with a time limit, and pages over 10 MB are refused.
- `XDG_CONFIG_HOME` is ignored unless it is an absolute path, so a key never lands in the current folder.

## [3.1.0] - 2026-12-30

### Added
- The start screen lists your newest recipes and searches your cookbook as you type.
- Sign in from the start screen with `Ctrl+L`, or by pasting a Parsely API key into the field.
- `imageUrl` in the JSON output of recipes parsed on your machine.
- Ingredient and step sections in the recipe view and in Markdown, and a `section` field on each ingredient and instruction in JSON.
- The recipe video and the yield in words, such as "12 muffins", in the recipe view and in Markdown. `yieldText` and `video` in JSON are filled for pages parsed on your machine too.
- Links shared through Google, Facebook, Instagram, Outlook, YouTube, DuckDuckGo, PrintFriendly, or JustTheRecipe, and AMP links, open the recipe they point to.

### Changed
- The terminal UI has a new design in the colors of the Parsely web app, with a smaller logo and straight-edged panels. Terminals with 256 or 16 colors get their own versions of it.
- `Esc` goes back instead of quitting. In a recipe, `q` quits.
- Tracking parameters such as `utm_source` and `fbclid` are removed from recipe addresses.
- The OpenAI fallback reads the text of the page, its titles and descriptions, and its recipe data, instead of the first 120,000 characters of HTML.

### Fixed
- `PARSELY_DISABLE_KEYCHAIN=1` now also applies to the terminal UI.
- `Ctrl+C` works when it arrives together with other keys.
- Stopping the terminal UI with a signal, or a crash, brings back the normal screen.
- A save that finishes after you left the recipe no longer marks the next recipe as saved, and a failed one is reported on the start screen.
- A server without link parsing is no longer reported as missing the CLI connection.
- Addresses that start with `HTTPS://` in capitals are accepted.
- Recipe data wrapped in CDATA or comment markers is read.
- The OpenAI fallback accepts answers with null fields.
- On small terminals, a long description no longer overwrites the recipe title and times. It scrolls with the ingredients and steps.
- Chinese, Japanese, and Korean recipes wrap at the right width, so their last lines can be reached.
- Unknown servings stay unknown instead of becoming 4 (`null` in JSON), and are left out of the recipe view. Pan sizes such as "one 9-inch tart" are no longer read as servings, and fractions such as 2.5 are kept.
- Doubled parentheses, "(, divided)", and scale markers such as "2x - 1 cup" that recipe plugins leave in the text are cleaned up.
- On a page with several recipe blocks, the one the page is about is used, not an empty copy of it.

## [3.0.0] - 2026-12-24

### Breaking
- Node.js 22.12 or later is required.
- `.env.local` in the working directory is no longer read. Set `OPENAI_API_KEY` in the environment or in `~/.config/parsely/.env`.
- Output is Markdown instead of the terminal UI when stdin or stdout is not a terminal.
- Unknown options, options a command does not use, extra arguments, and empty values are errors.
- Chromium runs with its sandbox on. In a container that cannot support it, set `PARSELY_DISABLE_BROWSER_SANDBOX=1`.

### Added
- `login`, `logout`, and `status` for a Parsely API key, stored in the system keychain or a private file.
- `list`, `search`, and `get` for your Parsely cookbook.
- `create`, `edit`, `move`, `remove`, and `folders` (list, create, rename, delete) to manage it. `remove` and `folders delete` ask first, or need `--yes` when stdin is not a terminal.
- `revision` in `get --json`, which `edit` uses to avoid overwriting newer changes.
- Distinct exit codes for invalid usage (2), login and access (3), not found (4), and conflicts (5).
- Parsing of photos, PDFs, text, Markdown, HTML, and stdin with a Parsely account.
- `--json`, `--markdown`, `--output`, `--save`, and `--folder`.
- Save, copy, and export shortcuts in the recipe view.
- `PARSELY_OPENAI_MODEL` to choose the OpenAI fallback model.
- A CI workflow.

### Changed
- The OpenAI fallback uses `gpt-6-luna`. The previous model stops working on 14 January 2027, so versions before 3.0.0 lose AI fallback on that date.
- The OpenAI fallback asks for structured output, and retries once without it for models that do not support it.

### Security
- Recipe pages cannot reach private or local addresses, including through redirects, popups, WebSockets, WebRTC, or names that change address. Chromium's traffic goes through a proxy inside Parsely, so system proxy settings no longer apply to it.
- Terminal escape sequences are removed from recipe text.
- `OPENAI_BASE_URL` can no longer redirect the OpenAI key to another host.
- Updated dependencies with known advisories.

## [2.4.0] - 2026-03-31

### Added
- Nutrition facts, description, and servings fields in recipe output
- `EnvMap` type exported from terminal utils for shared use
- `AppProps` interface exported for shared use by CLI runtime
- `buildOccurrenceKeys` utility for generating display occurrence keys
- PTY smoke test for CLI (`cli-runtime` tests)
- CLI runtime lifecycle tests
- Unit tests for display quit shortcut helper
- Terminal capability coverage tests

### Changed
- `RecipeCard` layout now mirrors web layout: title-first header, nutrition sidebar, times shown as numbers
- Prep/cook/total times now displayed as plain numbers (minutes) instead of formatted strings
- AI prompt rewritten for the new `Recipe` data shape
- Consolidated redundant `q` and `esc` quit hints in `RecipeCard`
- Consolidated redundant `q` and `esc` quit hints in `Footer`
- Scraping test expectations updated for new `Recipe` data shape
- `display quit shortcut` helper used app-wide instead of inline logic
- Use shared CLI runtime entrypoint across test and app entry

### Fixed
- Light mode text visibility in URL input
- Quit shortcut copy consistency across `RecipeCard` and `Footer`

### Security
- Browser fingerprint updated for scraper evasion

## [2.3.0] - 2026-03-05

### Added
- Centralized `AppPhase` type shared across all components
- `buildOccurrenceKeys` utility for consistent key generation
- Terminal art reference files for branding consistency
- Version read dynamically from `package.json` at runtime

### Changed
- Unused `ScrapingStatus` and `Welcome` components removed
- Package contents on npm restricted to only necessary files (`dist`, `public`, `README.md`, `LICENSE`)

### Fixed
- Browser fingerprint updated to improve scraper reliability

## [2.2.0] - 2026-03-03

### Added
- App-wide theme toggle (dark/light) accessible via `Ctrl+T`
- Display palette reset support
- Expanded terminal compatibility test matrix
- Display palette enabled for Apple Terminal
- Documentation for terminal themes and compatibility

### Changed
- Recipe text sanitized for terminal output (handling special characters, box-drawing chars)

### Fixed
- `Ctrl+T` theme toggle now works correctly inside text input
- Input flow and startup resilience improved
- Browser and AI scraping fallback logic improved
- Invalid recipe URL handling

## [2.1.0] - 2026-03-02

### Added
- Scrollable compact recipe view for constrained terminal heights
- Text wrapping utility with indentation support
- Exit shortcut hint on landing screen
- Footer label for escape key updated to indicate "back" navigation
- `Ctrl+T` keyboard shortcut documentation
- Unit tests for text wrapping utility

### Changed
- Complete redesign of the parsely terminal experience
- Full-screen terminal app shell
- Scraping progress reported during the scraping phase
- Footer status text shortened for narrow terminals
- Minimal welcome copy for short terminals
- Banner made compact on small viewports
- Tighter panel vertical padding

### Fixed
- Input conflicts on short/constrained terminals
- Layout collapse on narrow viewports
- URL submission on paste + Enter (reliable submission)
- `Ctrl+C` now properly delegates to app exit handler
- Active scrapes aborted on exit
- Full-screen redraws avoided in ink
- Ghostty terminal update synchronization

### Security
- Browser recipe extraction hardened

## [2.0.0] - 2026-02-28

### Added
- Interactive TUI built with Ink (React for terminals)
- Full-screen terminal UI with scrolling recipe display
- Scraping progress indicator
- Alternate screen management in CLI entrypoint
- `PARSELY_SYNC_OUTPUT` and `PARSELY_THEME` environment variables
- README updated for npm users with publishing config

### Changed
- CLI completely rewritten from Python/Pyppeteer to TypeScript/Ink/React
- URL normalization helpers extracted for reuse
- Viewport hook changed to resize-only behavior

### Fixed
- Input conflicts on short terminals
- Reliable URL submission on paste + Enter

### Removed
- Pyppeteer dependency (replaced by `puppeteer-core`)

## [1.0.0] - 2025-07-23

### Added
- Initial `parsely-cli` release: recipe scraper with Puppeteer and OpenAI fallback
- Browser-based recipe extraction with fingerprint evasion
- OpenAI-powered recipe parsing as fallback for sites without structured data
- `OPENAI_API_KEY` environment variable configuration
- Project documentation with usage examples
