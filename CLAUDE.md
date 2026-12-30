# CLAUDE.md — AI Assistant Context for Parsely CLI

This file provides context for AI assistants (Claude, Copilot, etc.) working on this project.

## Project Overview

Parsely CLI is a terminal-based recipe scraper that extracts structured data (ingredients, instructions, cook times) from recipe URLs. It uses dedicated Ink screens for the idle, scraping, display, and error phases, along with alternate-screen terminal behavior.

## Tech Stack

- **Runtime:** Node.js (v22.12+)
- **Language:** TypeScript (ESM, `"type": "module"`)
- **TUI Framework:** [Ink](https://github.com/vadimdemedes/ink) v5 — React renderer for the terminal
- **React:** v18 with hooks (`useState`, `useCallback`, `useInput`, `useApp`)
- **Browser Automation:** [Puppeteer-core](https://pptr.dev/) — headless Chrome for scraping (auto-detects system Chrome; no bundled Chromium)
- **HTML Parsing:** [Cheerio](https://cheerio.js.org/) — jQuery-like API for extracting JSON-LD
- **AI Fallback:** [OpenAI](https://platform.openai.com/) SDK — `gpt-6-luna` for recipe extraction (`PARSELY_OPENAI_MODEL` overrides)
- **TypeScript Executor:** [tsx](https://github.com/privatenumber/tsx) — runs .tsx files directly

## Architecture

### State Machine

The app uses a phase-based state machine in `src/app.tsx`:

```
idle → scraping → display
idle → sign-in → idle
scraping → error → scraping (enter tries again)
```

`Esc` returns to `idle` from every other phase.

The state machine still drives the app, but the layout now swaps between dedicated phase screens instead of presenting a single general shell.

### Component Tree

```
<App>
  {idle && <StartScreen />}
  {sign-in && <SignInScreen />}
  {scraping && <LoadingScreen />}
  {display && <RecipeScreen />}
  {error && <ErrorScreen />}
```

Each screen has a `draw…` function that paints a `Canvas`, a grid of cells, and a component that handles keys. `Screen` prints the grid through Ink. Ink 5 boxes have no background, so nothing is laid out with `<Box>`.

### Scraping Pipeline

1. **Puppeteer** → Launch headless Chrome → navigate → extract HTML
2. **Cheerio** → Parse HTML → find `<script type="application/ld+json">` → locate Recipe schema
3. **Parsing status** → Report a dedicated `parsing` phase back to the UI
4. **OpenAI fallback** → Send normalized page content to OpenAI → normalize the JSON response back into the shared `Recipe` shape

The browser path now uses a more browser-like Puppeteer configuration (`userAgent`, `accept-language`, and a small webdriver-masking shim) because some recipe sites return Cloudflare challenges to the default headless setup.

### Terminal Behavior

- `src/cli-runtime.ts` enters the terminal alternate screen before rendering Ink, restores it after exit, and explicitly resets the terminal background color on shutdown
- `src/cli-runtime.ts` enables synchronized output in terminals that are known to support DECSET 2026 reliably (`ghostty`, `WezTerm`, and Kitty-style `TERM` values)
- `useTerminalViewport()` reads live terminal width/height from Ink stdout and updates layout on resize
- `createFrameWriter` in `src/utils/terminal.ts` tells Ink the terminal has one more row than it does, so Ink never clears the whole screen, and writes each frame over the last one, clearing only the rows that changed
- `src/utils/terminal.ts` also gates advanced terminal features by environment so palette changes are enabled only for terminals we explicitly support, and are disabled inside multiplexers such as `tmux` and `screen`
- Screens leave out what does not fit: first the logo, then tags, then shortcuts
- `src/ui/line-editor.ts` strips pasted line breaks and escape sequences. `src/components/StartScreen.tsx` decides whether the text is a link, a file, a search, or an API key
- `src/app.tsx` owns an `AbortController` for the active scrape so `Ctrl+C` can abort browser or AI work before exiting
- `src/app.tsx` owns the active theme mode, auto-detects light/dark preference on startup, and lets `Ctrl+T` toggle the full app theme across all screens

### Key Files

| File | Purpose |
|------|---------|
| `src/cli.tsx` | Thin entry point — parses `--help`, `--version`, optional URL arg |
| `src/cli-runtime.ts` | CLI runtime — alt-screen, synchronized output, palette reset with DI for testing |
| `src/app.tsx` | Root component — theme mode, layout switching, phase orchestration |
| `src/theme.ts` | Color roles, a palette for each color depth, theme-mode detection — single source of truth for color |
| `src/services/scraper.ts` | All scraping logic — Puppeteer, Cheerio, OpenAI |
| `src/utils/browser-proxy.ts` | Loopback SOCKS5 proxy for all Chromium traffic — connects to checked public addresses only |
| `src/utils/helpers.ts` | ISO duration parser, URL validation, env config, URL host formatting |
| `src/utils/terminal.ts` | Terminal capability detection, render-height policy, synchronized-output, palette helpers |
| `src/hooks/useTerminalViewport.ts` | Terminal resize tracking |
| `src/hooks/useScreenKeys.ts` | Keys of the screen that is shown, from the moment it is drawn |
| `src/hooks/useDisplayPalette.ts` | Root-level hook that applies and resets the active terminal background color |
| `src/services/account.ts` | Sign-in and the connection to the cookbook |
| `src/ui/canvas.ts` | Grid of cells that every screen draws on |
| `src/ui/parts.ts` | Logo, header, field, message box, and shortcut line |
| `src/ui/line-editor.ts` | Typing, pasting, and cursor movement in a single line |
| `src/components/Screen.tsx` | Prints a canvas through Ink |
| `src/components/StartScreen.tsx` | Field for a link or a search, recent recipes, invitation to sign in |
| `src/components/SignInScreen.tsx` | Field for a Parsely API key |
| `src/components/LoadingScreen.tsx` | What is being fetched, and the current step |
| `src/components/RecipeScreen.tsx` | Ingredients and steps in one or two scrolling panels |
| `src/components/ErrorScreen.tsx` | What went wrong and what to try |
| `test/helpers.test.ts` | Input normalization and URL validation coverage |
| `test/browser-proxy.test.ts` | Proxy address rules, and a hostile page in real Chrome (skips without Chrome) |
| `test/scraper.test.ts` | Schema extraction and challenge detection coverage |
| `test/theme.test.ts` | Theme-mode detection, and the contrast of all text |
| `test/ui-layout.test.ts` | Every screen at many sizes |
| `test/start-screen.test.ts` | The running app against a pretend server: list, search, sign-in, errors |
| `test/canvas.test.ts`, `test/line-editor.test.ts` | Wide characters, and editing keys |
| `test/terminal.test.ts` | Terminal compatibility matrix, palette/sync helpers, and the frame writer |
| `test/cli-runtime.test.ts` | CLI runtime unit tests with mock stdout and render |
| `test/cli-pty.test.ts` | PTY integration tests for the alternate screen, Ctrl+C, signals, and stdin without a keyboard (uses python3) |
| `test/shortcuts.test.ts` | Keyboard shortcut coverage for ctrl chords, display quit, and theme toggle |
| `test/text-layout.test.ts` | Text wrapping coverage for titles and numbered instruction layout |

## Development Commands

```bash
npm start              # Run the CLI
npm run dev            # Run with file watching (auto-reload)
npm run typecheck      # Type-check without emitting
npm test               # Run helper and scraper unit tests
./run.sh               # Quick-start (installs deps if needed)
./run.sh <url>         # Scrape a specific URL immediately
```

## Environment Variables

- `OPENAI_API_KEY` — Required for AI fallback. Set in the environment or `~/.config/parsely/.env`; `.env.local` in the working directory is never read.
- `PARSELY_SYNC_OUTPUT` — Optional override for synchronized-output terminal writes (`1` forces on, `0` forces off).
- `PARSELY_DISPLAY_PALETTE` — Optional override for terminal background palette writes (`1` forces on, `0` forces off).
- `PARSELY_THEME` — Optional startup theme override (`light` or `dark`).
- `PARSELY_DISABLE_BROWSER_SANDBOX` — Optional opt-in (`1`) to pass `--no-sandbox` and `--disable-setuid-sandbox` to Chromium in restricted containers. **Warning:** turns off Chromium browser isolation; leave unset on normal workstations.

## Design Decisions

- **Ink over raw ANSI** — Declarative React components are easier to maintain than imperative terminal output. Ink uses Yoga (Flexbox) for layout.
- **Phase-based state** — A simple state machine (`idle | sign-in | scraping | display | error`) keeps the UI predictable.
- **Dedicated phase screens** — Idle, scraping, display, and error are intentionally different layouts rather than variants of one shared shell.
- **Alternate screen shell** — Parsely behaves like a focused terminal app, not a command that leaves the UI in shell history. The screen switch is handled in `src/cli-runtime.ts`, outside the React tree, to avoid corrupting Ink's render cycle.
- **Stable repaint path** — Ink v5 clears the whole terminal when rendered output fills the viewport, so `createFrameWriter` keeps Ink on incremental updates and writes each frame over the last one. Unchanged rows are written too, which repairs the screen after a warning on stderr or a resize. Never clearing them also reduces flicker in terminals like Ghostty.
- **Theme at the app root** — The active palette is applied once from `App` so all screens share the same background and theme toggle behavior.
- **Conservative terminal capability detection** — Palette updates are enabled only for terminals we explicitly recognize as safe defaults, and synchronized output is narrower still. Multiplexers and embedded terminals are treated as opt-in to avoid protocol regressions.
- **Synchronized output** — Parsely wraps Ink's stdout with DECSET 2026 escape codes only for terminals we explicitly trust for it by default: Ghostty, WezTerm, and Kitty-style `TERM` values. `PARSELY_SYNC_OUTPUT=1` forces this on and `PARSELY_SYNC_OUTPUT=0` disables it.
- **Display palette override** — Parsely writes OSC background-color sequences from the app root only in supported terminals or when explicitly forced with `PARSELY_DISPLAY_PALETTE=1`, and resets them again during runtime teardown.
- **Callback-driven scraping** — The scraper accepts an `onStatus` callback so the TUI can show real-time progress without polling.
- **Few cookbook requests** — The server limits requests per hour. Recent recipes are loaded once and again after a save, and searches wait for a pause in typing.
- **Defensive input handling** — The line editor removes line breaks, so paste-plus-enter works reliably in real terminals. API keys are masked and never searched for.
- **Abortable scraping** — The app keeps an `AbortController` per scrape so `Ctrl+C` or unmounting does not leave Puppeteer or OpenAI requests running in the background.
- **Challenge-aware browser mode** — The browser scraper uses a browser-like fingerprint and challenge detection to avoid falling back to AI on sites that block the default headless signature.
- **Puppeteer first, AI second** — Browser scraping is more reliable and doesn't require an API key. AI is the fallback, not the default. Uses `puppeteer-core` with auto-detection of system Chrome to avoid a heavy Chromium download.
- **Theme module** — Code names a role, such as `panel` or `accent`, and `theme.ts` turns it into a color for the row, the mode, and the color depth. With 16 colors or fewer, no backgrounds are painted.
- **ESM throughout** — The project uses ES modules (`"type": "module"`) for compatibility with Ink v5 which is ESM-only.

## Common Patterns

### Adding a new screen

1. Create `src/components/MyScreen.tsx` with a `drawMine(width, height, mode, view)` function that returns a `Canvas`
2. Name colors by their role from `src/theme.ts`, and reuse `src/ui/parts.ts`
3. Add a component that handles keys with `useScreenKeys()` and renders `<Screen canvas={…} />`
4. Add a phase in `src/app.tsx`, and the screen to the size test in `test/ui-layout.test.ts`

### Adding a new scraping strategy

1. Add the function to `src/services/scraper.ts`
2. Call it from `scrapeRecipe()` with appropriate `onStatus()` updates
3. Return a `Recipe` object with the `source` field set
4. The status message appears on the loading screen

### Modifying the theme

Edit `src/theme.ts`. The colors are those of the Parsely web app. `test/theme.test.ts` checks that text stays readable on every surface, in both modes and at each color depth.

## Testing

Run tests with:

```bash
npm test
```

The current suite covers runtime and helper behavior rather than deep Ink snapshot rendering:
- `test/helpers.test.ts` covers URL normalization and pasted newline sanitization
- `test/scraper.test.ts` covers JSON-LD extraction and challenge-page detection
- `test/theme.test.ts` covers theme detection and `Ctrl+T` toggle helpers
- `test/terminal.test.ts` covers render-height buffering, synchronized-output detection, palette detection, and env-matrix compatibility cases for common macOS and Linux terminals
- `test/cli-runtime.test.ts` covers alt-screen lifecycle, palette reset, and synchronized stdout injection
- `test/cli-pty.test.ts` covers alt-screen entry/exit, Ctrl+C, signals, and stdin without a keyboard under a real PTY from Python's `pty` module (skipped without `python3`)
- `test/shortcuts.test.ts` covers phase-relevant shortcut helpers
- `test/text-layout.test.ts` covers title wrapping and hanging indentation for steps
