# AdiNalysis

Review **finished Chess.com games** in the sidebar with Stockfish 17 lite.
See where the game turned, compare how much win probability you lost on quick
moves versus moves you thought through, read a deterministic explanation of
why each move got its grade, explore alternative moves and nested variations
with the same local engine, and play the engine's best lines directly on the
Chess.com board.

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
- **Interactive continuations:** play the engine's recommendation move by move
  on the real Chess.com board (see the next section).
- **Explore variations:** while reviewing a finished game, play or navigate to
  an alternative line, including nested branches and variations of either
  colour. AdiNalysis reads the board's actual position and automatically
  evaluates the moves with Stockfish, updating the board badge, evaluation bar,
  arrows, move inspector and relevant variation move markers for that position.
  Returning to the original game restores the played review immediately. The
  original game's accuracy, estimated ratings, statistics, classifications and
  cached analysis are never changed by variation analysis.

## Retry Mistakes

On a **finished** game record or an `/analysis` page with a completed PGN:

- Choose **Retry this move** on an eligible inaccuracy, mistake, miss or blunder,
  or use **Retry mistakes** above the report. The game queue shows an eligible
  count and supports player, grade, and phase filters and three orderings.
  The default is largest mistakes first and your color when Chess.com identifies
  you as one of the players. Otherwise the default is both players. Phase
  filtering is a heuristic based on move number and remaining material.
- Make a move before seeing the recommendation. While training, AdiNalysis
  hides its regular report and board annotations. Hints go from a concept to
  the piece type to its starting square. **Reveal answer** shows the original
  move, your attempts, the recommendation, comparable evaluations and
  numbered SAN, without executing anything.
- **Chess.com board:** on game records and `/analysis`, use the existing move
  list to navigate when available. Start positions require an exact canonical
  FEN; an attempt must follow a board interaction and be a legal single-move
  child of that observed position. Native input, navigation and FEN support
  vary by page. No retry uses automatic board playback.
- **Local training board:** the same supported page types offer an expandable,
  flippable board as a fallback. Select a piece and destination, then a promotion
  piece if needed. Use Tab or the arrow keys to reach squares. It does not update
  or replace Chess.com’s board. No retry modes are enabled on `/play` or incomplete
  games. Chess.com’s own UI is outside AdiNalysis’s concealment controls.
- Skip, revisit, or retry positions; exit and later resume the latest unfinished
  session for the same game. The summary distinguishes independent solutions,
  assisted solutions, reveals and skips. Reveals can include positions already
  solved. Retrying a seen answer does not count as an independent solve.

### How attempts are accepted

Training uses the saved review’s Stockfish version, depth and two-line MultiPV
settings. It reuses scored MultiPV lines or matching cached position evaluations;
unrated moves get a search of the resulting position. Scores are normalized to
the mover for comparisons, shown from White’s perspective in the UI.

| Result | Rule |
|---|---|
| Best move | The verified top recommendation. Repeating the original inferior move is not a solution. |
| Equally strong | Improves on the played move and is at most 2 win-probability percentage points and 45 centipawns below the reference, or preserves a forced win regardless of mate length. Escaping a forced loss can also qualify when within 5 points of the reference. When all moves lose by force, a slower mate for the opponent can match the reference. |
| Good improvement | At least 4 points better than the played move, at most 6 points and 100 centipawns below the reference. Mate is treated separately from centipawns. |
| Insufficient / incorrect | Improving but outside the acceptable range; or failing to improve or losing the reference's forced win. |

These are conservative training thresholds, not new review grades. The eleven
classifications, original accuracy and estimated ratings are unchanged.

### Saved training progress

`adinalysis_persist_retry_<encoded game key>` is a local, versioned record
(`schema: 1`) containing sessions keyed by UUID. Each session has a revision,
creation/update timestamps, queue, cursor, progress, and active/summary/finished
status. Each queued position stores its starting FEN, original move and grade,
color, phase, engine settings, and compact reference/played evals with up to 24
plies of PV. Progress stores attempted UCIs/SAN and verdicts (up to 40 attempts),
hint count, last-attempt time, reveal state and completion status. It does not
store full-game analysis per attempt.

The service worker serializes writes and rejects stale revisions from another
tab. Training survives seven-day analysis-cache expiry. Quota errors leave
previous progress intact and allow practice to continue in memory.

**Manual check on Chess.com:** open a completed game at a mistake, start a
retry, and confirm AdiNalysis hides its review. Verify the starting position
and try a manual move, or switch to **Use local training board**. Try the
hints, reveal the answer, then close and reopen the review to resume. Test a
flipped board and verify the feature disappears when you leave for `/play`.
Cloudflare blocked automated access; the Brave checks use a local fixture.

## Interactive engine continuations

v0.11.1 turns the stored engine lines into a demonstration on the actual
Chess.com board — no separate board, no screenshot, the real one.

- **Show best line** — shown beside the recommended alternative in the move
  inspector. The board first navigates to the position *before* the explained
  move, then plays the engine's full principal variation for both colours,
  one move every 800 ms by default.
- **Show consequence** — for inaccuracies, mistakes, misses and blunders. It
  starts from the position *after* the inferior move and plays the opponent's
  strongest response and continuation, so you can compare what you played
  with what follows from it.
- **Show best continuation** — plays the best continuation from the currently
  displayed position, clearly distinct from the recommended alternative to
  the previous move.
- **Playback controls:** play/pause, previous, next, restart, jump to the end,
  return to the original position, and 0.5×/1×/2× speed. Playback stops
  automatically when you move a piece, navigate elsewhere, switch games or
  close the panel. **Return** restores the position you were viewing before
  starting playback, which can differ from the line's starting position.
- **Clickable notation:** the line is rendered as numbered SAN
  ("24. Re1 Qd7 25. Nf3 Rad8"); each move is a button that seeks the real
  board to that position, and the move currently shown is highlighted.
  Long lines wrap inside narrow sidebars.
- **Multiple engine lines:** the panel lists up to three ranked lines with
  their evaluation (or mate score), SAN and a play button. The two
  lines already stored by the full-game review are reused first; **More
  lines** requests a single extra on-demand search (up to MultiPV 3) that is
  cached per position and never runs during a full-game analysis. If an old
  cache holds only one line, that one line is shown — lines are never
  fabricated.
- **Extend line:** at the end of a continuation, asks the engine for a deeper
  continuation from the final position (reusing any cached evaluation there)
  and appends it. Lines are never extended past checkmate, stalemate or draw.
- **Honest integration:** every continuation move is validated with chess.js
  before it is played and materialized as variation nodes in the existing
  review tree, so replaying a line never creates duplicate nodes, and the
  played game's grades, accuracy and stats are untouched. Continuation moves
  themselves receive no invented classifications or evaluations; if you
  revisit them by hand afterwards, the normal variation analysis grades them.

### Native board integration

Playback drives the page's own `wc-chess-board` game object through the
existing MAIN-world bridge. Before each command the bridge checks that the
same board still reports a completed game at the expected FEN. Playback is
restricted to game-record and analysis URLs, never the `/play` surface. Moves must
match the board's legal-move list, and the extension checks the resulting
position afterwards. Stepping backwards uses Chess.com's
documented keyboard navigation (the same arrow keys the site itself handles)
or its move-list rows — no coordinate clicks. If the capability check confirms
the native interfaces are unavailable, playback controls are disabled and you
can expand **Read engine lines** for ranked, numbered SAN. If navigation cannot
be confirmed after playback starts, playback stops and the extension resumes
tracking the board's actual position. Native Chess.com compatibility is deferred
in v0.11.2; the fallback does not try to automate the board another way.

Because chess.com's board internals are undocumented and the live site is
behind Cloudflare (automated verification requests return HTTP 403), the
playback behaviour is verified by the local Brave/Playwright harness against
a chess.com-like board simulation, and the bridge fails honestly if the real
site differs. To verify manually on Chess.com: open a **finished** game,
open **AdiNalysis**, seek to a mistake, click **Show best line** and confirm
the board plays the engine's moves, pause/resume and change speed, click an
individual move in the line, click **Return**, and confirm the report's
accuracy and grades are unchanged. Repeat for **Show consequence**, from
a nested variation, and with the board flipped. On an unfinished game, the
review and playback controls should not appear.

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
| `page.js` and `content.js` | Read the game, check for a completed result, track the actual board position, and display the report in the sidebar. `page.js` also exposes capability-checked native board playback commands (move, navigate) that are verified against the board's own position. |
| `content.css` | Style the AdiNalysis tab, responsive report, move badges, board annotations and the continuation playback panel. |
| `positions.js` and `lib/chess.js` | Match FEN / move history / rendered pieces to a legal move tree, identify deviations and variation branches, and cache results per position and move. |
| `continuation.js` | Pure continuation helpers: chess.js-validated principal-variation replay (including castling, en passant, promotion and terminal positions), numbered SAN token formatting, engine-line extraction from stored packs (old and new cache shapes), and continuation start-position resolution. |
| `training.js`, `training-eval.js`, `training-hints.js` | Retry queue, legal attempt checks, conservative acceptance policy, and engine-backed hints and comparison. |
| `training-ui.js`, `training-storage.js` | Sidebar and local fallback board, stale-request cancellation, resume and versioned progress. |
| `storage.js` | Versioned storage: compact game summaries, separate seven-day engine caches, backwards-compatible cache lookup keyed by starting FEN and played moves, and safe storage operations. Other persistent namespaces are reserved, not implemented features. |
| `background.js` | Manage the offscreen document, isolate variation and continuation cancellation, and serialize migration, expiry and review writes across tabs. |
| `offscreen.js` and `engine.js` | Parse the PGN and evaluate game and variation positions using up to six local Stockfish workers, isolate variation and continuation cancellation sessions, store full MultiPV lines (`contLines`) with evaluation packs, and run on-demand continuation searches (up to 3 lines, cached per position) that never run during a full-game review. |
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
or telemetry is used. Ephemeral full-game caches (`game_*`) are stored in
`chrome.storage.local` and expired after seven days (or evicted oldest-first if
storage quota is reached). Compact game summaries are stored separately and
survive cache expiry and eviction. Compatible older reviews are migrated before
cleanup; a failed migration leaves its source reviews intact. If storage
remains full, the report still works in memory but might not be retained after
reload. There is no history dashboard in this release.

## Tests

Run `node --test` from the repository root with Node.js 22.12+ (also run in CI
via `.github/workflows/test.yml`). These zero-dependency tests cover move
classification, opening lookup, accuracy scoring, position / variation tree
tracking (including FEN and rendered piece fallbacks, transpositions, special
moves and nested PGN variations), tactical and positional detectors, move
explanations, continuation replay, the page bridge, and the v0.11.2 foundation
suite (`tests/storage.test.mjs` and `tests/foundation.test.mjs`) covering schema
migration, legacy cache fallback, quota-error eviction, persistent history
retention, stable game identity, concurrent variation/continuation cancellation
lanes, LRU cache eviction, castling detection, and RTL isolation. These tests do
not load the extension in a browser.

Browser integration is exercised separately with a local Brave/Playwright
harness (`ccr-publish-tools/check-tab.mjs`):
`node check-tab.mjs --clean --branches --board --cont --retry`. The `--retry`
stage checks manual native attempts, the local board, concealment, hints,
uncached Stockfish evaluation, reveal, progress restoration and unfinished
exclusion. The `--cont` stage
installs a chess.com-like stateful board simulation (move API, legal-move list,
keyboard navigation, move-list clicks) and checks best-line and consequence
start positions, automatic playback on the simulated board, pause/resume and
the 2× speed, clicking individual continuation moves (including backwards),
returning to the exact original position, switching engine lines, on-demand
"More lines", repeated playback without duplicate tree nodes, rapid
start/stop/jump cancellation, old cached reviews with a single stored line,
and unfinished-game exclusion.

Across three local Brave Opera Game runs, retry setup took 90–93 ms (Start
button to visible position), a cached attempt 2.5–2.7 ms, an uncached
depth-17 attempt 450–460 ms, and the first hint 6.6–11.5 ms. These are sample
measurements, not live Chess.com timings; Stockfish search time depends on
the position.

Local Node benchmark: validating and converting two 17-ply PVs to SAN took
5.9 ms median and 8.0 ms p95 over 150 runs, excluding Stockfish, rendering and
board navigation. Full-game analysis still uses the same depth and MultiPV
count; the new cache fields retain more of the output from those searches.
In one Brave fixture run, the first move took 785 ms (including the deliberate
start delay), playback at 2× averaged approximately 410 ms per ply, and
seeking back from the end of a 21-ply line to its second move took 110 ms.
These are local fixture measurements, not timings from Chess.com.

Local comparison of `explainMove` on the 33-ply Opera Game with synthetic engine
packs and six moves labeled mistakes, using seven fresh Node processes per
version. No Stockfish search or UI time is included.

| Metric | v0.11.1 | v0.11.2 |
|---|---:|---:|
| Median time for all 33 explanations | 911.4 ms | 287.6 ms |
| Median time per move | 19.9 ms | 5.9 ms |
| p95 time per move | 61.7 ms | 24.7 ms |

The fixture's explanation objects were identical. A separate deterministic
533-ply grading comparison across 11 games produced identical classifications,
losses, and accuracy. To reproduce, extract `git archive v0.11.1` into a
separate directory and pass that directory to
`node benchmarks/foundation.mjs /path/to/baseline`.

## Screenshots

The Opera Game analyzed in Brave using a local test board and sidebar:
[AdiNalysis](screenshots/AdiNalysis.png) · [Great move](screenshots/board-great.png) ·
[Knight arrows](screenshots/board-knight.png) · [Retry Mistakes: local board and third hint](screenshots/retry-mistakes.png)

## Version history

Use `main` for installation. Version `0.11.3` adds **Retry Mistakes**: single
moves and filtered queues, verified manual board interaction and a local
fallback, fair-play guards, progressive hints, engine-backed scoring, and
resumable progress that does not change the report. Version `0.11.2` strengthens the **foundation,
performance and stability**: separate cancellation lanes for variation and
continuation requests in `background.js` and `offscreen.js`; a versioned
storage layer (`storage.js`) separating ephemeral 7-day `game_*` caches from
persistent `adinalysis_meta` / `adinalysis_persist_*` records with automatic
schema migration, oldest-first quota eviction and compact game summaries;
stable starting-FEN and mainline-based `/analysis` cache IDs with legacy raw-PGN fallback;
correct start-position evaluation lookup and castling-rights checks; RTL bidi
isolation for English explanations, SAN tokens and evaluation signs; shared
read-only `Chess` reuse, single-pass `overloadedDefenders()`, LRU SEE caches,
castling-loss short-circuiting and single-scan `paint()` guards; read-only
numbered SAN when the native move API is unavailable; `AGENTS.md`, JSDoc definitions and a
GitHub Actions test workflow (`.github/workflows/test.yml`). Version `0.11.1`
adds **interactive engine
continuations**: “Show best line”, “Show consequence” and “Show best
continuation” actions in the move inspector that play the stored Stockfish
lines move by move on the real Chess.com board through a capability-checked,
verified page bridge; a compact playback panel with play/pause, previous,
next, restart, jump to end, return to the original position and 0.5×/1×/2×
speed; clickable numbered SAN notation with a current-move highlight; up to
three ranked engine lines with on-demand extra searches (cached, never during
a full-game review); an “Extend line” action that analyses deeper from the
final position; and chess.js-validated, duplicate-free integration with the
variation tree that leaves the original review data untouched. Version
`0.11.0` adds local deterministic move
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
