# AdiNalysis

Review **finished Chess.com games** in the sidebar with Stockfish 17 lite.
See where the game turned, compare how much win probability you lost on quick
moves versus moves you thought through, read a deterministic explanation of
why each move got its grade, and explore alternative moves and nested
variations with the same local engine.

## Install

1. [Download the ZIP](https://github.com/TheBossAdi1/Chess_Analysis_Extention/archive/refs/heads/main.zip)
   and extract it, or clone this repository. No build step is required.
2. Open `chrome://extensions` in Chrome 116+ or `brave://extensions` in Brave.
3. Turn on **Developer mode**, choose **Load unpacked**, and select the folder
   containing `manifest.json`.
4. Open a completed game on Chess.com or refresh an existing game tab.
5. Select **AdiNalysis** beside **Analysis** in the top sidebar row. If you
   updated an unpacked copy, reload it on the extensions page first.

## Read a report

Switch back to **Analysis** to see the original move list. The extension's
toolbar button reopens **AdiNalysis**.

- **Game summary:** see the result, opening, accuracy, estimated game ratings
  and move classifications for both players. Ratings are estimates, not official
  Chess.com ratings.
- **Advanced Stats:** compare opening, tactics, strategy and endgame performance
  for both sides. The icons summarize average win probability lost. These are
  local estimates; a dash means there are no moves in that group.
- **View All Stats:** see the numbers behind the icons and, when move times are
  available, compare your losses in the under-5s, 5–15s and over-15s groups.
- **Evaluation graph:** click or drag to jump to a move. The inspector follows
  the graph, move list and board navigation.
- **Move inspector:** check the played move, time spent, win probability lost,
  alternatives and the engine's continuation. Every graded move also gets a
  concise explanation of why it earned that classification, concept tags, and
  an expandable **Why this grade?** section with the evaluation change, basis
  and engine line. For inaccuracies, mistakes, misses and blunders the
  inspector names the stronger engine alternative and what it does better.
- **Board annotations:** the destination square shows the same move badge as
  the report. Toggle **Best arrows** to see the top two choices in green and
  amber. Knight arrows follow an L-shaped path.
- **Explore variations:** while reviewing a finished game, play or navigate to
  an alternative line, including nested branches and variations of either
  colour. AdiNalysis reads the board's actual position and automatically
  evaluates the moves with Stockfish, updating the board badge, evaluation bar,
  arrows, move inspector and relevant variation move markers for that position.
  Returning to the original game restores the played review immediately. The
  original game's accuracy, estimated ratings, statistics, classifications and
  cached analysis are never changed by variation analysis.

## Move explanations

AdiNalysis v0.11 adds a fully local, deterministic explanation layer for all
eleven grades: **Brilliant, Great, Forced, Book, Best, Excellent, Good,
Inaccuracy, Mistake, Miss and Blunder**. Explanations are built from the
actual position before and after the move, legal continuations, the move
record, and the already-cached Stockfish evaluations and principal variations.
No extra engine searches, network calls or randomness are involved.

- **Tactical concepts:** checkmate and forced mates, missed mates, allowed
  mates, forks and allowed forks, pins, skewers, discovered attacks and checks,
  double checks, back-rank weaknesses, trapped pieces, overloaded defenders,
  removal of a defender, deflection, decoy, zwischenzug, sound and unsound
  sacrifices, promotions and promotion threats, passed-pawn pushes, perpetual
  check, stalemate, hanging pieces, and material won in the engine line.
- **Positional concepts:** castling and lost castling rights, development,
  central control, open and semi-open files, rook activity, outposts, bishop
  pair, favourable and unfavourable exchanges, endgame king activity, legal
  move mobility, pawn structure (isolated, doubled and backward pawns), and a
  weakened king pawn shield. These are conservative, concrete changes caused
  by the move and never overrule a tactical fact or the evaluation.
- **Honest fallback:** when no tactic or positional cause can be validated,
  the explanation says only what the evaluation change shows (for example,
  “lets the evaluation slip from +0.14 to -0.2”) instead of inventing a
  reason.
- **Why the grade:** the expandable details show the evaluation before and
  after, whether the basis is tactical, positional or evaluation-only, the
  validated signals, and the engine line. Important tactics are prioritised,
  and at most three concept tags are shown to keep the narrow sidebar compact.
- **Bad moves and alternatives:** for inaccuracy, mistake, miss and blunder,
  the played move's key problem is stated first and the engine's best
  alternative is shown with why it is stronger. If the played move was already
  the engine's top choice, no misleading alternative is shown.
- **Variations and cache:** explanations work for both colours, nested
  variations, cached intermediate variation moves, and old cached reviews
  created before v0.11 that lack `lines` or `secondWin`. Switching to a
  variation clears the old explanation immediately while the engine works,
  and returning to the original game restores its explanation instantly.
  Results are cached by position, move, grade and evaluation inputs with a
  bounded in-memory cache; original review statistics and stored analysis are
  never modified.

## How it works

| Component | Role |
|---|---|
| `page.js` and `content.js` | Read the game, check for a completed result, track the actual board position, and display the report in the sidebar. |
| `content.css` | Style the AdiNalysis tab, responsive report, move badges and board annotations. |
| `positions.js` and `lib/chess.js` | Match FEN / move history / rendered pieces to a legal move tree, identify deviations and variation branches, and cache results per position and move. |
| `background.js` | Manage the offscreen document, relay review and variation requests, and clean up cached games. |
| `offscreen.js` and `engine.js` | Parse the PGN and evaluate game and variation positions using up to six local Stockfish workers. |
| `classify.js` and `openings.json` | Combine engine scores, tactical checks and opening names into move labels. SEE and hanging-piece results are cached with bounded caches and an optimised legal-attacker lookup. |
| `tactics.js` | Board-geometry tactical detectors and validation helpers: hanging pieces, forks, pins, skewers, discovered attacks, double check, back-rank weakness, trapped pieces, overloaded defenders, removal/deflection/decoy, zwischenzug, sacrifices, promotions, passed pawns, mate and perpetual checks. |
| `positional.js` | Conservative positional deltas: development, castling, castling rights, central control, mobility, pawn structure, open files, outposts, rook activity, bishop pair, exchanges, king safety and endgame king activity. |
| `explain.js` | Deterministic explanation orchestrator: prioritises validated reasons, builds 1–3 sentence explanations and alternative advice, and keys the explanation cache by every input that can change the result. |
| `review.html`, `review.css`, `review.js` | Standalone viewer for stored games. |

Stockfish runs in an offscreen extension document at depth 17, with two
principal variations per search. Workers reset between positions to make
evaluations repeatable. Switching games cancels the previous review. When you
move quickly between positions during variation exploration, superseded
variation searches are cancelled and stale replies are ignored.

## Privacy and fair play

This extension is for post-game analysis. It checks the board's PGN for a
finished result before starting a review or variation analysis; it does not
provide live-game assistance. It can request the PGN and move times from
Chess.com using your existing browser session.

The engine and opening book are bundled locally. No external analysis service
or telemetry is used. Game records are cached in `chrome.storage.local`;
the service worker removes records older than seven days when it starts.

## Tests

Run `node --test` from the repository root with Node.js 22.12+.
These zero-dependency tests cover move classification, opening lookup, accuracy
scoring, and position / variation tree tracking, including FEN and rendered
piece fallbacks, transpositions, special moves and nested PGN variations.
They also include positive and negative detector cases for the tactical
(`tests/tactics.test.mjs`) and positional (`tests/positional.test.mjs`)
layers, and explanation tests (`tests/explain.test.mjs`) for all eleven
classes, both colours, special moves, stalemate/perpetual checks, variation
context, old cached reviews without `lines`/`secondWin`, stale/invalid input
handling and cache-key coverage. The suite has 128 tests and does not load the
extension in a browser. Browser integration (including explanation rendering,
expandable details, variation clearing, cached-review restoration and board
badges) is exercised separately with a local Brave/Playwright harness.

Local Node benchmark of `explainMove` on a 30-ply synthetic review with varied
grades (no engine search time included): about 48 ms average cold per move
(median 29 ms, p95 169 ms, max 240 ms; ~1.45 s for the whole game), and about
0.003 ms per move once the explanation cache is warm.

## Screenshots

The Opera Game analyzed in Brave using a local test board and sidebar:
[AdiNalysis](screenshots/AdiNalysis.png) · [Great move](screenshots/board-great.png) ·
[Knight arrows](screenshots/board-knight.png)

## Version history

Use `main` for installation. Version `0.11.0` adds local deterministic move
explanations for all eleven classifications, including tactical/positional
signal detection, alternative-move advice for bad moves, concept tags, an
expandable “Why this grade?” breakdown, cached explanations across variations
and old cached reviews, and a faster SEE/attacker lookup. Version `0.10.0`
renames the extension to **AdiNalysis** and adds automatic Stockfish analysis
for alternative moves and nested variations without modifying the original
review. Version `0.9.1`
unifies move badges and draws scaled knight arrows; version `0.9.0` introduces
the AdiNalysis sidebar tab and two-player post-game stats. Tag `v0.8.5` points
to the original working extension import. Earlier tags preserve reconstructed
snapshots, not the original release history. Some differ only in documentation
and metadata, and some are incomplete. For example, the `v0.1.0` snapshot lacks
`classify.js` and its manifest says `0.8.5`. The original separate-tab
iterations were not recovered. The `archive(v0.8.5)` commit precedes the
working import.

## License

Copyright (C) 2026 Adnan Muhannad Adi

[GNU GPL v3](LICENSE) · [Third-party notices](THIRD-PARTY.md)
