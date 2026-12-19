# AGENTS.md — AdiNalysis

Guidance for AI coding agents and contributors working on **AdiNalysis**, a free, local Manifest V3 browser extension for post-game Chess.com analysis.

## Core Principles & Constraints

- **100% local & free:** All engine analysis runs locally with bundled Stockfish 17 lite WASM (`engine/`). No external analysis services, API keys, or telemetry.
- **Completed games only:** Never provide analysis, hints, or board playback on unfinished or live games (`/play` surfaces are explicitly blocked in both `page.js` and `content.js`). Verify `[Result "1-0"|"0-1"|"1/2-1/2"]` before analyzing or navigating.
- **Preserve native Chess.com integration:** Keep the native move list mounted behind the `#ccr-sum` panel. Do not replace Chess.com's board or move-list handlers.
- **Backward compatibility:** Preserve reading of existing `sf17-wintr5` cached reviews (including older caches lacking `lines`, `secondWin`, or `contLines`, and legacy raw-PGN `/analysis` keys).
- **Do not alter grading semantics unnecessarily:** `classify.js` ports WintrChess grading rules and accuracy aggregation. Do not change classification thresholds or accuracy formulas unless explicitly requested.
- **No build step:** All files ship directly as ES modules / MV3 scripts. Any new module imported dynamically by `content.js` must be listed in `manifest.json` under `web_accessible_resources`.
- **RTL safety:** Keep `direction: ltr; unicode-bidi: isolate;` on `#ccr-sum` and inline SAN/eval/explanation elements so English text, `+`/`-` signs, and SAN tokens render correctly on RTL Chess.com locales.

## Architecture

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest (`minimum_chrome_version: 116`, permissions: `storage`, `offscreen`). |
| `background.js` | Module service worker: manages offscreen lifecycle, isolates variation, continuation and training cancellation, and serializes persistent writes and cache cleanup. |
| `offscreen.html` / `offscreen.js` | Runs Stockfish 17 lite inside extension CSP (`'wasm-unsafe-eval'`). Separate per-tab variation, continuation and training sessions; stores full MultiPV lines under `contLines` without altering `pack.lines`. |
| `engine.js` | UCI worker wrapper (`Engine`, `EnginePool`, up to 6 workers). Sends `ucinewgame` + `isready` before every search for deterministic, hash-independent evals. |
| `storage.js` | Versioned storage foundation (`SCHEMA_VERSION = 1`). Separates ephemeral `game_*` caches (7-day TTL, quota-evictable oldest-first) from persistent `adinalysis_meta` and `adinalysis_persist_*` records (history, stats, retry progress, puzzles, repertoire, preferences). Exports `playedLine`, `stableId`, `legacyStableId`, `canonicalGameKey`, `buildGameSummary`, `saveGameSummary`, `loadGameCache`, `saveGameCache`, `ensureSchema`, `cleanupGameCache`. |
| `classify.js` | WintrChess-faithful 11-class move classifier, opening book lookup (`openings.json`), LRU-bounded SEE/hanging caches (`SEE_CACHE_MAX = 6000`), and accuracy aggregation. |
| `positions.js` | `ReviewTree` and `renderedPlacement()`: path-specific variation tree, transpositions, nested PGN indexing, DOM/FEN reconciliation. |
| `continuation.js` | Pure chess.js-validated PV replay, numbered SAN token formatting, `packLines` (new & legacy caches), and `originFor`. |
| `training*.js` | Retry queue, independent acceptance logic, hints, sidebar/local-board controls and versioned progress. Keep training state out of `content.js`; it supplies read-only review context and native navigation/observation. |
| `tactics.js` | Pure tactical detectors (`buildContext`, read-only `ctxBoard` reuse, single-pass `overloadedDefenders`). Never mutate `ctx.beforeChess` or `ctx.afterChess`. |
| `positional.js` | Conservative positional detectors reusing `ctxBoard`. |
| `explain.js` | Deterministic explanation generator (`explainMove`, `explanationKey`) over all 11 classes. |
| `page.js` | MAIN-world bridge for `wc-chess-board`: reads PGN/flip/FEN/history and exposes capability-checked `board-capabilities`, `board-move`, and `board-nav`. |
| `content.js` / `content.css` | On-page UI coordinator: game collection, SPA monitoring, `#ccr-tab` / `#ccr-sum` sidebar panel, eval graph, stats/clock leak panel, board overlay (`#ccr-board-layer`), variation tracking, explanation cache, and continuation playback controller. |
| `review.html` / `review.js` / `review.css` | Legacy standalone game viewer (not wired into the main sidebar flow). |

## Storage & Cache Compatibility

- **Ephemeral tier:** `game_<id>` records hold full `marks`, `evals`, `contLines`, and raw PGN. Safe to evict oldest-first on quota errors and expire after 7 days (`GAME_CACHE_TTL_MS`).
- **Persistent tier:** `adinalysis_meta` and `adinalysis_persist_*` (`history`, `stats`, `retry`, `puzzles`, `repertoire`, `prefs`) are **never** touched by cleanup or quota eviction.
- **Identity:** On `/analysis`, `stableId(pgn)` hashes the starting FEN and normalized mainline. `loadGameCache()` checks the legacy raw-PGN key and can match older records after headers or variations change.
- **Error handling:** Keep review writes and maintenance in the service worker's storage queue. Never expire or evict migration sources if storing their summaries failed. Do not add `unlimitedStorage` unless genuinely necessary.
- **Retry progress:** `adinalysis_persist_retry_<encoded game key>` stores schema-1 snapshots with optimistic revisions. Never evict training history from the cache cleanup path. Training analysis uses its own cancellation lane and the review's search settings; no automatic board writes.

## Performance Guidelines

- Pass pre-parsed read-only `Chess` instances (`ctxBoard(ctx, 'before' | 'after')` or `sharedChess`) to read-only detectors. Never mutate shared instances; clone before `.remove()` or `.move()`.
- Prefer cheap preconditions (e.g., checking `castlingRightsOf` before generating legal moves, checking `VAL[p.type] < min` before SEE, checking `r.san.endsWith('#')` instead of cloning for mate checks).
- In `content.js`, query `moveNodes()` once per `paint()` pass and guard canvas/inspector updates with lightweight signatures (`graphSig`, `inspectSig`).
- Do not change the `offscreen.js` Stockfish worker lifecycle without demonstrating a safe, measurable improvement that does not bloat idle memory.

## Deferred Limitation

- Automatic engine continuation playback works in the simulated Brave/Playwright harness (`--cont`) but fails on live Chess.com because the native board move API is unavailable. Leave the playback infrastructure intact and disable buttons gracefully when `!caps.move` while keeping readable engine notation visible.

## Testing

- **Unit & regression tests (Node.js 22.12+):**
  ```bash
  node --test
  ```
  CI runs this on every push and pull request via `.github/workflows/test.yml`.
- **External Brave/Playwright integration harness:**
  Located outside this repo at `/home/boss/Desktop/ai/ccr-publish-tools/`:
  ```bash
  cd /home/boss/Desktop/ai/ccr-publish-tools
  node check-tab.mjs --clean --branches --board --cont --retry
  ```
  Note: `check-tab.mjs` copies this repository into `local-extension/`, rewrites `manifest.json` `matches` to `http://localhost/*`, and drives headless Brave against a simulated Chess.com page. `--clean` uses a fresh browser profile so it cannot load stale service worker or offscreen scripts.

## Versioning & Release Workflow

1. Bump `version` in `manifest.json`.
2. Update `README.md` (and `AGENTS.md` if architecture/constraints changed).
3. Run `node --test` and the external Brave harness (`check-tab.mjs --clean --branches --board --cont --retry`).
4. Commit cleanly, create an annotated/lightweight tag (`vX.Y.Z`), and push `main` and the tag.

## Upcoming Roadmap

New features should live in dedicated, testable ES modules loaded dynamically from `content.js` (keeping `content.js` thin):

1. Advanced game statistics (builds on `adinalysis_persist_stats` & `history`)
2. Engine customization (builds on `adinalysis_persist_prefs`)
3. Personalized puzzles generated from completed games (`adinalysis_persist_puzzles`)
4. Player performance dashboard (`adinalysis_persist_history` & `stats`)
5. Opening repertoire trainer (`adinalysis_persist_repertoire`)
6. Public release preparation (icons, gating `data-ccr-debug`, deciding fate of `review.html`/`review.js`)
