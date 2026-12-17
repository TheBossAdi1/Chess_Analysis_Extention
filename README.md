# Chess Clock Review

A Chrome extension that reviews your finished chess.com games with Stockfish — **inside
chess.com's own sidebar**, next to the move list. No new tab, no overlay on the board.

And unlike every other free reviewer, it grades **the clock**, not just the move.

## Install

1. Open `chrome://extensions` (or `brave://extensions`).
2. Turn on **Developer mode** (top right).
3. **Load unpacked** → select this folder.

## Use

1. Finish a game on chess.com (or open a finished one).
2. The report appears **above the move list, in chess.com's own sidebar**:
   - winner + opening name + result
   - an accuracy ring per player with **estimated game rating**, average win%
     lost per move, and best-move count
   - the clock verdict — the differentiator — with loss bars per time bucket
   - a live eval bar and an eval graph you can click or drag to scrub
   - a current-move inspector under the graph: the move shown with its class,
     win% loss and think time, plus the engine's #1/#2 alternatives (with evals
     and the top PV line) for the position before that move — so a "best" move
     that wasn't the #1 arrow is explained on the spot
   - the full classification table (Brilliant → Blunder) for both sides
   - a footer with ply count, depth and engine
   - **a coloured badge on the board itself** (in the corner of each move's
     destination square), so you see the classification on the position, not just
     in the move list. The badge is a fixed overlay positioned from the board's
     real rect (chess.com's board component wipes light-DOM children on every
     re-render); it tracks scroll/resize/flips and stays inside edge squares
     - **best-move arrows on the board** (chess.com-style arrows from the current
       position to the engine's top 2 moves — green for #1, smaller amber for #2 —
       updated on every navigation; toggleable via "Best arrows" in the footer)
3. Every move in chess.com's move list gets a badge; hover it for the exact win%
   lost. Clicking a move on the graph clicks chess.com's own move node, so its
   board and eval follow along. The panel/board badge also follow chess.com's
   own navigation — arrow keys and its prev/next buttons — by reading their
   selected-move marker, with a step fallback if a build doesn't expose one.
4. Click the **Review** header to fold the report away when you want the move
   list back.
5. Switch games in the same tab (chess.com is a SPA): the running analysis is
   **cancelled** (engines get UCI `stop`), the panel/dots/board badge are wiped,
   and a late result for the old game is ignored instead of painting over the
   new one.

Everything is computed locally. The first run of a game takes a second or two;
after that the result is cached in `chrome.storage.local`, so reloading the page
paints the report immediately without touching Stockfish.

## How it works

```
content.js  (isolated world)
  notices the finished game, injects the panel into #board-layout-sidebar,
  colours chess.com's own move nodes
        │  chrome.runtime.sendMessage({type:'analyze', pgn})
        ▼
background.js  (service worker)
  creates the offscreen document, relays messages both ways
        │
        ▼
offscreen.html / offscreen.js
  chess.js → FENs
  engine.js → N Stockfish workers, one position each
  classify.js → win% deltas → Brilliant … Blunder
        │  analysis-progress / analysis-done
        ▼
content.js repaints the panel and the per-move badges
```

### Why an offscreen document

chess.com's page CSP forbids `wasm-unsafe-eval`, so Stockfish cannot run in the
content script. Extension pages have their own CSP, so the engine runs in an
invisible `chrome.offscreen` document and ships results back. That also keeps the
engine out of the page's main thread.

### Getting the game

1. `fetch('/callback/live/game/{id}', { credentials: 'include' })` — chess.com's own
   JSON, same origin, no host permission needed. Carries `pgn` and `moveTimestamps`.
2. `page.js` in the **MAIN world** reads `wc-chess-board.game.getPGN()` directly.
3. Last resort: scrape the SAN out of the move list.

Clock data comes from `moveTimestamps`, falling back to the move list's
`data-time` attributes (deciseconds: `11` → `1.1s`).

### Why it's fast

Extensions can't use `SharedArrayBuffer`, so one engine is stuck on one thread. The
win isn't threads *inside* a position — it's N engines on N positions *at once*.
`EnginePool` spawns `hardwareConcurrency - 1` workers (capped at 6).

Bundled engine is **Stockfish 17 lite** (the build WintrChess uses), searched
at one fixed **depth 17 with 2 MultiPV lines on every position** — the same
setup as wintrchess.com. A depth-14 base pass with selective deepening was
tried first and dropped: shallow evals moved labels around and never matched
a uniform-depth analysis.

Every search starts with `ucinewgame` (clears the transposition table and
search histories). Without it, a reused pool worker's answer for a position
depends on which positions it searched before — and with several workers, on
timing. Measured on a 65-ply game, the old build changed 47/66 evals and
flipped 10 classifications between two identical runs. With the hash cleared
per search, a depth-limited single-thread search is a pure function of the
FEN: reruns are bit-identical (verified in Node and in Brave, storage wiped).
Measured: 65 plies ~8 s, 33 plies ~5.5 s in Brave.

## What makes it different

Every other free reviewer grades the move. This one also grades **the clock**:

- win% lost per move, bucketed by thinking time (< 5 s / 5–15 s / > 15 s)
- how many bad moves you made while rushing
- three loss bars in the panel (`<5s` / `5–15s` / `>15s`), so the leak is visible
  and not just described
- a one-line verdict that names the worst bracket: *"You lose 8.4% per move when
  you move in under 5s, versus 1.2% when you take your time. Speed is your leak."*
  If the buckets are flat it says so instead of inventing a story.

## Classification

Classification is a rule-for-rule port of WintrChess' `classify`
(WintrCat/wintrchess-lib): forced → theory → miss → win%-loss bands, with
brilliant/critical tested only on moves the bands call "best". Thresholds
are in **win-probability points**, not centipawns, so being -9.0 vs -10.0
correctly counts as nothing. Verified against their own unit-test samples:
16/16 expected labels match.

| Label | Rule (WintrChess) |
|---|---|
| Forced | the resulting position has exactly one legal move |
| Book ("theory") | resulting board position is in the opening book (board FEN only, any ply) |
| Miss | opponent's last move lost ≥10 win% points, and this move loses 70–140% of that gift |
| Brilliant | best move + real SEE sacrifice (`getHangingPieces` ≥2 net, existing-capture credited), not trapped/desperado, no danger-levels refutation, position matters (< +700cp after, 2nd-best not winning anyway), not escaping check |
| Great ("critical") | best move, position matters as above, not a capture of free hanging material, 2nd-best loses ≥8.5 win% points vs the top move |
| Best | engine's top move, or win% loss < 1 (mate-to-mate special case included) |
| Excellent / Good ("okay") | win% loss < 3.5 / < 7 |
| Inaccuracy / Mistake / Blunder | < 10 / < 20 / else |

Note the consequence of matching WintrChess exactly: a move that is *not*
the engine's top move can never be brilliant there, however pretty the
sacrifice — e.g. 13. Nb5 in the test game grades "excellent" (1.4% loss),
and 15. Bf2 grades "best", same as on wintrchess.com.

Accuracy per move: `103.1668 * exp(-0.04354 * loss) - 3.1669`.
Overall accuracy: mean of the arithmetic and harmonic mean.

## Verified

**Engine + offscreen pipeline** — Stockfish 17 lite, depth 17, 2 lines,
hash cleared per search (deterministic):

```
Opera Game (33 plies, ~5.5 s in Brave):
accuracy  w 98.0 | b 88.4
7. Qb3 great   10. Nxb5 great   12. O-O-O great   16. Qb8+ forced

Real 1-min game vs jalalah505 (65 plies, ~8 s):
accuracy  w 92.1 | b 84.9
13. Nb5 excellent   15. Bf2 best   (no brilliants — neither is the top move,
                                    same verdict as wintrchess.com)

Determinism — same PGN analysed twice:
old build: 47/66 evals differ, 10 classifications flip
new build: 0 evals differ, 0 classifications flip (Node and Brave)
```

**Content script** — jsdom page with a synthetic chess.com sidebar:

```
report injected above the move list ..... ok (inside #board-layout-sidebar)
badges on exactly the ply nodes ......... 19/19 (move-number cell untouched)
accuracy rings .......................... 56.9 / 56.9, game rating 872
clock verdict ........................... "you lose 25.0% per move when you move in under 5s…"
clock buckets ........................... <5s 25.0% / 5–15s – / >15s 0.0%
footer .................................. "20 plies · depth 17 · Stockfish 17 lite"
header click ............................ collapses, click again expands
graph click ............................. seeks to move 5, eval + badge follow
survives chess.com re-render ............ panel + badges re-applied
analyze requests after 3 s idle ......... 1
```

**Inline panel, real extension** — unpacked build loaded into headless Brave,
synthetic chess.com page, no cached analysis, Stockfish 17 lite depth 17:

```
5.5s  33 moves        <- panel fills in from the offscreen engine

report head ............. "White won" / Philidor Defense · 1-0
accuracy rings .......... 98.0 / 88.4
game ratings ............ 2680 / 1971   loss 0.6% / 2.9%   best 6 / 8
clock bars .............. <5s 0.8% / 5–15s 0.5% >15s 0.5%
clock verdict ........... "your bad moves are spread evenly across the clock…"
classification .......... 11 rows, White/Black columns, 8 non-zero
badges .................. 33, one per ply in chess.com's own move list
board badge ............. coloured circle on the destination square of the current move, honoured board flip
eval bar ................ ends on +M1 for the mate
graph ................... 632x104 canvas, click/drag to scrub
```

**Cached path** — reloading the page reuses the analysis from
`chrome.storage.local`, so the panel paints instantly with no engine run.

`review.html` is still in the folder as a standalone viewer of a cached game
(`chrome-extension://<id>/review.html?g=<game id>`), handy for debugging. The
extension never links to it.

## Limitations / next steps

- **Live games are never analysed.** The panel only appears once `[Result]` is set.
- `moveTimestamps`'s exact shape isn't guaranteed by chess.com. `normalizeTimes()`
  accepts per-move durations, epoch timestamps, and wrapped objects.
- Depth 14 base + depth 17 for brilliant/great candidates; a full depth-17
  pass over every position would roughly triple the wait for little gain.
- **Game rating is an estimate** derived from accuracy on a fixed curve. chess.com
  computes theirs from engine agreement; we don't have that signal, so the number
  is monotonic with accuracy but not identical to theirs.
- Average loss is measured in win-probability points, not centipawns, so a sound
  sacrifice doesn't count as a blunder (ACPL would punish it).
- The panel is tall. It folds on a header click, but a compact summary + expand
  button would fit chess.com's sidebar better.
- Pre-analysis while the game-over screen is still up (so the panel is instant) is
  the next win.
- No lichess yet. `matches` is chess.com only.
- The sidebar selectors are `#board-layout-sidebar`, `.board-layout-sidebar`,
  `.game-sidebar`, then the move list's parent. If chess.com renames them, the
  panel silently won't appear — check the console for `[ccr]`.

## Licensing

**GPLv3**, because it bundles GPL code.

| Component | License | Source |
|---|---|---|
| Stockfish 17 lite (stockfish.js) | GPLv3 | `engine/` |
| chess.js | BSD-2-Clause | `lib/` |
| cburnett pieces (via chessground) | GPLv2+ | `pieces.css` |
| Opening names | CC0 | `openings.json` (lichess-org/chess-openings) |

Classification thresholds and the win% formula are the standard public ones used
across the chess tooling ecosystem (Lichess, chess.com). The code here is original.
