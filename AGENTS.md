# AGENTS.md

Context for coding agents working in `parsely-cli`.

## Overview

Parsely CLI is a full-screen terminal recipe scraper built with Ink. The app takes a recipe URL, tries to recover structured recipe data from the page, and renders the result as a plated terminal view with ingredients, timings, and instructions.

The runtime flow is:

1. `src/cli.tsx` parses CLI args/help/version and hands control to `src/cli-runtime.ts`.
2. `src/cli-runtime.ts` owns the alternate screen, synchronized stdout proxying, Ink mounting, and terminal cleanup.
3. `src/app.tsx` runs a phase-based UI state machine: `idle -> scraping -> display`, `scraping -> error`, `idle -> sign-in -> idle`, and back to `idle` with `Esc` from any of them.
4. The UI swaps between dedicated phase screens instead of keeping a single general shell mounted across the whole flow.
5. `src/services/scraper.ts` attempts browser/schema extraction first, then falls back to OpenAI only when needed.
6. The display phase renders the recipe in `src/components/RecipeScreen.tsx`.

## Stack

- Node.js 22.12+
- TypeScript with ESM (`"type": "module"`)
- React 18
- Ink v5 for terminal rendering
- `chalk` for the color support of the terminal, and `string-width` for the width of text
- `puppeteer-core` for browser extraction
- `cheerio` for schema parsing
- OpenAI SDK for fallback extraction

## Current UI Model

Every screen has a `draw…` function that returns a `Canvas`, and a component that handles keys. Tests call the `draw…` function.

### Idle

- `src/components/StartScreen.tsx`
- One field takes a link, a file path, a search, or a pasted API key. `readTyped` decides which
- Signed in, it lists the newest recipes and searches the cookbook. The server limits requests, so searches wait for a pause in typing and are kept for the session

### Sign in

- `src/components/SignInScreen.tsx`
- The key is always masked

### Scraping

- `src/components/LoadingScreen.tsx`
- Shows what is being fetched and the current step. `Esc` cancels

### Display

- `src/components/RecipeScreen.tsx`
- Two panels from 84 columns, one below that. Everything must be reachable by scrolling

### Error

- `src/components/ErrorScreen.tsx`
- `Enter` tries again, and `Esc` returns to the start screen with the typed text still there

## Terminal Behavior

- The CLI uses the terminal alternate screen while Parsely is open.
- `src/cli-runtime.ts` owns alternate-screen entry/exit, stdout wrapping, and shutdown cleanup. Keep that behavior out of `src/cli.tsx` and out of the React tree.
- Ink clears the whole terminal, scrollback included, when its output fills the screen. `createFrameWriter` in `src/utils/terminal.ts` reports one more row to Ink than there is, and writes each frame over the last one. It clears only the rows that changed, but writes all of them, so a warning on stderr cannot leave the screen broken.
- Synchronized output defaults on only for Ghostty, WezTerm, and Kitty-compatible terminals unless `PARSELY_SYNC_OUTPUT` overrides it.
- `src/hooks/useDisplayPalette.ts` applies the active app background from the root `App` tree when palette support is enabled, and runtime cleanup resets the terminal default background on exit.
- `Ctrl+C` should abort any in-flight scrape before exit.

## Scraping Pipeline

Primary path:

1. Launch system Chrome/Chromium via Puppeteer
2. Load the page and recover HTML
3. Parse `application/ld+json` blocks with Cheerio
4. Extract a `Recipe` schema when available

Fallback path:

1. Detect that browser/schema extraction was insufficient
2. Call OpenAI (`gpt-6-luna`, or `PARSELY_OPENAI_MODEL`)
3. Normalize the result into the shared `Recipe` shape

The app is intentionally browser-first. Do not make AI the default path.

## Files That Matter

- `src/cli.tsx`: thin CLI entrypoint for args/help/version
- `src/cli-runtime.ts`: terminal runtime, alt-screen lifecycle, synchronized stdout wrapping, cleanup
- `src/app.tsx`: state machine, input flow, scrape orchestration
- `src/services/scraper.ts`: browser extraction, schema parsing, AI fallback
- `src/components/StartScreen.tsx`: start view, cookbook search, and what `Enter` does with the typed text
- `src/components/RecipeScreen.tsx`: recipe presentation
- `src/ui/canvas.ts`: grid of cells that every screen draws on
- `src/ui/parts.ts`: logo, header, field, shortcut line
- `src/ui/line-editor.ts`: paste-safe single-line text input
- `src/services/account.ts`: sign-in and cookbook connection
- `src/utils/browser-proxy.ts`: proxy that keeps Chromium off the local network; every launch must use its options
- `src/utils/helpers.ts`: URL normalization and input sanitization
- `src/utils/shortcuts.ts`: phase-aware keyboard shortcut helpers
- `src/utils/text-layout.ts`: wrapping helpers for titles and instructions
- `src/utils/terminal.ts`: render-height, synchronized output, background helpers
- `src/theme.ts`: color roles and palettes for each color depth

## Development Commands

```bash
npm install
npm start
npm run dev
npm run typecheck
npm test
npm run build
```

## Working Rules

- Prefer `rg` for search.
- Use `apply_patch` for file edits.
- Keep the terminal UI minimal; avoid reintroducing clutter on the landing screen.
- Keep the colors of the Parsely web app: the green fade behind white panels. Name a role from `src/theme.ts`, never a color.
- Keep boxes straight-edged and slim.
- Keep layout responsive to narrow and short terminals.
- Avoid changes that reintroduce full-screen redraw flicker.
- If you change terminal rendering behavior, verify in a real TTY, not only with static reads.

## Testing Expectations

Before finishing UI or scraper changes, run:

```bash
npm run typecheck
npm test
npm run build
```

If the work touches React layout or terminal rendering, also run:

```bash
npx -y react-doctor@latest . --verbose --diff
```

The current docs and tests should stay aligned on coverage for:

- CLI runtime teardown in `test/cli-runtime.test.ts`
- PTY alt-screen smoke coverage in `test/cli-pty.test.ts`
- Shortcut helpers in `test/shortcuts.test.ts`
- Text layout helpers in `test/text-layout.test.ts`
- Screens at every size in `test/ui-layout.test.ts`
- The running app in `test/start-screen.test.ts`. Tests must set `PARSELY_DISABLE_KEYCHAIN=1` and `XDG_CONFIG_HOME`, so they never touch a real login

## Existing Docs

- `README.md` already exists and covers install, usage, and developer setup.
- `README.md` should describe phase-aware shortcuts, `src/cli-runtime.ts`, and the dedicated start, sign-in, loading, recipe, and error screens.
- `CLAUDE.md` contains broader assistant-oriented project notes and should stay aligned with the current runtime/test structure.
