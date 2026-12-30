# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
