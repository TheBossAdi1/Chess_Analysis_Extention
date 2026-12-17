> **Archive · v0.6.0** — Reconstructed from ccr-history/v0.6.0. This is an archive snapshot, not an original release. The content script is unchanged from the preceding snapshot. Use [main](https://github.com/TheBossAdi1/Chess_Analysis_Extention/tree/main) for installation.

# Chess Clock Review

A Chrome extension that reviews your **finished** chess.com games with a local
Stockfish engine — right in chess.com's own sidebar, next to the move list.
No new tab, no overlay over the board.

The pitch: every free reviewer grades *the move*. This one also grades
*the clock* — how much win probability you lost while thinking, and how your
accuracy changes under time pressure.

## Scope & fair play

- **Finished games only.** The extension activates on `/game/…` pages for
  completed games and produces a post-game report. It does not inspect,
  hint at, or assist in live games, and it is not designed to be used that
  way.
- **Private by construction.** Analysis runs locally against the PGN your
  own browser already fetches from chess.com. Nothing is uploaded anywhere.

## How it works

1. Detect the finished game under the sidebar (PGN + per-move timestamps).
2. Feed every position to a local Stockfish 17 engine running in an
   offscreen document (chess.com's CSP forbids wasm in the page itself).
3. Classify each of your moves and roll the numbers up into a report drawn
   right above the move list:
   - the result (winner, final score, opening name),
   - a per-player accuracy ring with an estimated game rating and average
     win-% lost per move,
   - an eval bar and an **interactive eval graph** you can click or drag to
     scrub through the game,
   - the **clock verdict** — average win-% loss and error rate per think-time
     bucket (<1s, 1–3s, 3–10s, 10–30s, >30s),
   - a colour dot on every move in the move list, with the **current move
     highlighted** in the list,
   - a small table counting each class for White and Black.
4. **Local cache** — finished analyses are stored in `chrome.storage.local`
   so revisiting a game shows the report instantly without re-running
   Stockfish.
5. **Cached-game viewer** — open `review.html?id=<game_id>` to browse a
   previously-analysed game with the full interactive graph and tables.

## Roadmap

| Version | What lands |
|---|---|
| 0.1.0 | End-to-end local analysis: game detection, UCI Stockfish in offscreen doc, eval dump |
| 0.2.0 | Inline sidebar report: result, accuracy, eval bar, move badges, class table |
| 0.3.0 | Scoring: logistic win%, strict class ladder, opening-book detection + unit tests |
| 0.4.0 | Interactive eval graph, navigation sync with chess.com's move list |
| 0.5.0 | Time angle: think-time buckets, clock verdict, loss under time pressure |
| 0.6.0 | Robustness: analysis cancel/supersede, stale-result guards, local cache + viewer |
| 0.8.0 | WintrChess-exact deterministic grading (SF17, depth 17, per-search hash reset) |
| 0.8.1+ | Body-level board overlay, navigation-following markers, best-move arrows, move inspector |

## Repository layout

```
manifest.json    MV3 manifest
content.js       the on-page review (sidebar UI, game discovery)
classify.js      move classification (pure logic, unit-testable)
offscreen.js     runs the engines, assembles the report payload
engine.js        UCI wrapper + engine pool for Stockfish (wasm)
engine/          Stockfish 17 lite (wasm build + its license)
lib/             chess.js (PGN/FEN parsing)
page.js          main-world bridge: hands the board PGN to the content script
offscreen.html   tiny host page for the engine worker
background.js    service worker: owns the offscreen doc, relays messages
openings.json    opening book (epd-keyed, ~430 KB)
review.*         local viewer for a cached/finished analysis
tests/           zero-dependency unit tests (node:test)
```

## Status

**v0.6.0** — the extension is now robust: starting a new analysis cancels
any in-flight one for the old game; stale results from other games are
ignored (PGN guard); finished games are cached locally keyed by game ID
with the engine tag `sf17-d14`, so a reload shows the report instantly.
A standalone viewer (`review.html`) lets you browse any cached analysis
with the full interactive graph, class table, and clock breakdown. Depth
remains 14 (sf17-d14).

The deterministic WintrChess-exact grading (depth 17, per-search hash
reset, 2 MultiPV) is next.

## License

GPLv3 — see [LICENSE](LICENSE). This project bundles the GPL-licensed
Stockfish engine, so the whole extension is released under GPLv3.

Copyright (C) 2026 Adnan Muhannad Adi
