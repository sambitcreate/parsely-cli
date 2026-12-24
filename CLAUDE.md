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
     ↘ error → scraping (retry submit)
display → idle (new recipe)
```

The state machine still drives the app, but the layout now swaps between dedicated phase screens instead of presenting a single general shell.

### Component Tree

```
<App>
  {idle && <LandingScreen />}
  {scraping && <LoadingScreen />}
  {display && <RecipeCard />}
  {error && <Banner /> + <ErrorDisplay /> + <Panel><URLInput /></Panel> + <PhaseRail /> + <Footer />}
```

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
- `src/utils/terminal.ts` keeps the Ink tree one row shorter than the terminal so Ink stays on its incremental-update path instead of clearing the entire screen on each render
- `src/utils/terminal.ts` also gates advanced terminal features by environment so palette changes are enabled only for terminals we explicitly support, and are disabled inside multiplexers such as `tmux` and `screen`
- `src/app.tsx` collapses non-essential panels on shorter terminals so the URL input remains visible and usable
- `src/components/URLInput.tsx` strips pasted CR/LF characters, treats `Enter` as submit, and shows phase-appropriate hints under the field
- `src/app.tsx` owns an `AbortController` for the active scrape so `Ctrl+C` can abort browser or AI work before exiting
- `src/app.tsx` owns the active theme mode, auto-detects light/dark preference on startup, and lets `Ctrl+T` toggle the full app theme across all screens

### Key Files

| File | Purpose |
|------|---------|
| `src/cli.tsx` | Thin entry point — parses `--help`, `--version`, optional URL arg |
| `src/cli-runtime.ts` | CLI runtime — alt-screen, synchronized output, palette reset with DI for testing |
| `src/app.tsx` | Root component — theme mode, layout switching, phase orchestration |
| `src/theme.ts` | Theme registry, theme-mode detection, symbols — single source of truth for styling |
| `src/services/scraper.ts` | All scraping logic — Puppeteer, Cheerio, OpenAI |
| `src/utils/browser-proxy.ts` | Loopback SOCKS5 proxy for all Chromium traffic — connects to checked public addresses only |
| `src/utils/helpers.ts` | ISO duration parser, URL validation, env config, URL host formatting |
| `src/utils/terminal.ts` | Terminal capability detection, render-height policy, synchronized-output, palette helpers |
| `src/hooks/useTerminalViewport.ts` | Terminal resize tracking |
| `src/hooks/useDisplayPalette.ts` | Root-level hook that applies and resets the active terminal background color |
| `src/components/Banner.tsx` | Shell header with status badge and current host |
| `src/components/Panel.tsx` | Shared bordered panel primitive |
| `src/components/PhaseRail.tsx` | Pipeline view for browser, parsing, and AI stages |
| `src/components/URLInput.tsx` | Bordered text input with validation and newline-safe submit handling |
| `src/components/RecipeCard.tsx` | Responsive recipe deck — summary, timing, ingredients, instructions |
| `src/components/LandingScreen.tsx` | Idle landing screen with Parsely wordmark and centered URL input |
| `src/components/LoadingScreen.tsx` | Minimal loading state shown between landing and recipe display |
| `src/components/Footer.tsx` | Status line and dynamic keybind hints based on current phase |
| `src/components/ErrorDisplay.tsx` | Error recovery panel with troubleshooting guidance |
| `test/helpers.test.ts` | Input normalization, URL validation, and SSRF guard coverage |
| `test/browser-proxy.test.ts` | Proxy address rules, and a hostile page in real Chrome (skips without Chrome) |
| `test/scraper.test.ts` | Schema extraction, challenge detection, SSRF redirect, AI fallback, and mocked integration coverage |
| `test/theme.test.ts` | Theme-mode detection and toggle coverage |
| `test/terminal.test.ts` | Terminal compatibility matrix, render height, and palette/sync helper coverage |
| `test/cli-runtime.test.ts` | CLI runtime unit tests with mock stdout and render |
| `test/cli-pty.test.ts` | PTY integration tests for the alternate screen, Ctrl+C, and stdin without a keyboard (uses python3) |
| `test/shortcuts.test.ts` | Keyboard shortcut coverage for ctrl chords, display quit, and theme toggle |
| `test/text-layout.test.ts` | Text wrapping coverage for titles and numbered instruction layout |
| `test/ui-layout.test.ts` | Responsive landing, recipe card, compact footer, and loading layout coverage |

## Development Commands

```bash
pnpm install --frozen-lockfile  # Install pinned dependencies
pnpm start                      # Run the CLI
pnpm run dev                    # Run with file watching (auto-reload)
pnpm typecheck                  # Type-check without emitting
pnpm test                       # Run all nine test suites
pnpm build                      # Compile TypeScript to dist/
pnpm audit                      # Audit dependency advisories
./run.sh                        # Quick-start (installs deps via pnpm if needed)
./run.sh <url>                  # Scrape a specific URL immediately
```

## Environment Variables

- `OPENAI_API_KEY` — Required for AI fallback. Set in the environment or `~/.config/parsely/.env`; `.env.local` in the working directory is never read.
- `PARSELY_SYNC_OUTPUT` — Optional override for synchronized-output terminal writes (`1` forces on, `0` forces off).
- `PARSELY_DISPLAY_PALETTE` — Optional override for terminal background palette writes (`1` forces on, `0` forces off).
- `PARSELY_THEME` — Optional startup theme override (`light` or `dark`).
- `PARSELY_DISABLE_BROWSER_SANDBOX` — Optional opt-in (`1`) to pass `--no-sandbox` and `--disable-setuid-sandbox` to Chromium in restricted containers. **Warning:** turns off Chromium browser isolation; leave unset on normal workstations.

## Design Decisions

- **Ink over raw ANSI** — Declarative React components are easier to maintain than imperative terminal output. Ink uses Yoga (Flexbox) for layout.
- **Phase-based state** — A simple state machine (`idle | scraping | display | error`) keeps the UI predictable.
- **Dedicated phase screens** — Idle, scraping, display, and error are intentionally different layouts rather than variants of one shared shell.
- **Alternate screen shell** — Parsely behaves like a focused terminal app, not a command that leaves the UI in shell history. The screen switch is handled in `src/cli-runtime.ts`, outside the React tree, to avoid corrupting Ink's render cycle.
- **Stable repaint path** — Ink v5 clears the whole terminal when rendered output fills the viewport, so Parsely deliberately leaves one row free to stay on incremental updates and reduce flicker in terminals like Ghostty.
- **Theme at the app root** — The active palette is applied once from `App` so all screens share the same background and theme toggle behavior.
- **Conservative terminal capability detection** — Palette updates are enabled only for terminals we explicitly recognize as safe defaults, and synchronized output is narrower still. Multiplexers and embedded terminals are treated as opt-in to avoid protocol regressions.
- **Synchronized output** — Parsely wraps Ink's stdout with DECSET 2026 escape codes only for terminals we explicitly trust for it by default: Ghostty, WezTerm, and Kitty-style `TERM` values. `PARSELY_SYNC_OUTPUT=1` forces this on and `PARSELY_SYNC_OUTPUT=0` disables it.
- **Display palette override** — Parsely writes OSC background-color sequences from the app root only in supported terminals or when explicitly forced with `PARSELY_DISPLAY_PALETTE=1`, and resets them again during runtime teardown.
- **Callback-driven scraping** — The scraper accepts an `onStatus` callback so the TUI can show real-time progress without polling.
- **Explicit pipeline UI** — Browser fetch, parsing, and AI fallback are surfaced as distinct stages so users can see which path produced the recipe.
- **Defensive input handling** — URL submission is handled locally in `URLInput`, with CR/LF sanitization so paste-plus-enter works reliably in real terminals.
- **Abortable scraping** — The app keeps an `AbortController` per scrape so `Ctrl+C` or unmounting does not leave Puppeteer or OpenAI requests running in the background.
- **Challenge-aware browser mode** — The browser scraper uses a browser-like fingerprint and challenge detection to avoid falling back to AI on sites that block the default headless signature.
- **Puppeteer first, AI second** — Browser scraping is more reliable and doesn't require an API key. AI is the fallback, not the default. Uses `puppeteer-core` with auto-detection of system Chrome to avoid a heavy Chromium download.
- **Theme module** — All colors are centralized in `theme.ts` for easy customization and consistency.
- **ESM throughout** — The project uses ES modules (`"type": "module"`) for compatibility with Ink v5 which is ESM-only.

## Common Patterns

### Adding a new component

1. Create `src/components/MyComponent.tsx`
2. Import theme: `import { theme } from '../theme.js';`
3. Prefer composing with `Panel` for bordered surfaces before introducing a new one-off container
4. Use Ink primitives: `<Box>`, `<Text>`, `useInput()`, `useApp()`
5. Import in `src/app.tsx` and add to the appropriate phase/layout

### Adding a new scraping strategy

1. Add the function to `src/services/scraper.ts`
2. Call it from `scrapeRecipe()` with appropriate `onStatus()` updates
3. Return a `Recipe` object with the `source` field set
4. Update `PhaseRail` if the strategy should appear as a user-visible stage

### Modifying the theme

Edit `src/theme.ts` — the module now defines both light and dark themes, startup detection, and toggle helpers. Keep the Parsely green accent stable across modes and make sure `recipePaper` remains suitable for terminal background application.

## Testing

Run tests with:

```bash
pnpm test
```

The current suite covers all nine test files:
- `test/helpers.test.ts` covers URL normalization, SSRF IP/DNS guards, and pasted newline sanitization
- `test/scraper.test.ts` covers JSON-LD extraction, challenge-page detection, AI validation, SSRF redirect checks, and mocked end-to-end scrape flows
- `test/theme.test.ts` covers theme detection and `Ctrl+T` toggle helpers
- `test/terminal.test.ts` covers render-height buffering (including narrow-terminal footer wrapping), synchronized-output detection, palette detection, and env-matrix compatibility cases for common macOS and Linux terminals
- `test/cli-runtime.test.ts` covers alt-screen lifecycle, palette reset, and synchronized stdout injection
- `test/cli-pty.test.ts` covers PTY smoke behavior for alt-screen entry/exit under `script(1)`
- `test/shortcuts.test.ts` covers phase-relevant shortcut helpers
- `test/text-layout.test.ts` covers title wrapping and hanging indentation for steps
- `test/ui-layout.test.ts` covers responsive landing, recipe card, compact footer, and loading copy layout helpers
