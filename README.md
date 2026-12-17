> **Archive · v0.8.4** — Reconstructed from ccr-history/v0.8.4. This is an archive snapshot, not an original release. The content script is unchanged from the preceding snapshot. Use [main](https://github.com/TheBossAdi1/Chess_Analysis_Extention/tree/main) for installation.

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
6. **Board overlay** — a classification badge on the destination square of
   the current move, drawn on a body-level layer that survives chess.com's
   board re-renders.
7. **Navigation sync** — the badge and inspector follow chess.com's own
   move navigation (move-list markers, arrow keys, prev/next buttons).
8. **Best-move arrows** — the engine's top two moves drawn as chess.com-style
   arrows on the board (green #1, amber #2), with a "Best arrows" toggle
   in the footer.
9. **Current-move inspector** — under the graph: the move played, its class,
   win-% loss, think time, the engine's #1/#2 alternatives with evals,
   and the top PV line.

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
| 0.8.1 | Body-level board overlay: badge survives re-renders, panel reorganized |
| 0.8.2 | Badge/inspector follows chess.com navigation (move-list markers + arrow-key fallback) |
| 0.8.3 | Best-move arrow (chess.com style) on the board |
| 0.8.4 | Top-2 arrows (green #1, amber #2) + Best arrows toggle |
| 0.8.5 | Current-move inspector with before-alternatives and PV line |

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

**v0.8.4** — the engine's top two moves are now drawn on the board as
chess.com-style arrows: green #1 (thicker) and amber #2 (thinner,
underneath). A "Best arrows" toggle in the footer shows/hides both
arrows. The current-move inspector under the graph now shows the engine's
#1/#2 alternatives with evals and the top PV line (up to 6 moves). The
board layer has a heal mechanism that restores it if chess.com's board
re-render removes it. Grading remains WintrChess-exact (sf17-wintr5,
depth 17, 2 MultiPV).

The final polish — screenshots, install instructions, architecture docs,
privacy section, and full test suite — is next.

## License

GPLv3 — see [LICENSE](LICENSE). This project bundles the GPL-licensed
Stockfish engine, so the whole extension is released under GPLv3.

Copyright (C) 2026 Adnan Muhannad Adi
