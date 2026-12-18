# AdiNalysis

Review **finished Chess.com games** in the sidebar with Stockfish 17 lite.
See where the game turned, compare how much win probability you lost on quick
moves versus moves you thought through, and explore alternative moves and
nested variations with the same local engine.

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
  alternatives and the engine's continuation.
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

## How it works

| Component | Role |
|---|---|
| `page.js` and `content.js` | Read the game, check for a completed result, track the actual board position, and display the report in the sidebar. |
| `content.css` | Style the AdiNalysis tab, responsive report, move badges and board annotations. |
| `positions.js` and `lib/chess.js` | Match FEN / move history / rendered pieces to a legal move tree, identify deviations and variation branches, and cache results per position and move. |
| `background.js` | Manage the offscreen document, relay review and variation requests, and clean up cached games. |
| `offscreen.js` and `engine.js` | Parse the PGN and evaluate game and variation positions using up to six local Stockfish workers. |
| `classify.js` and `openings.json` | Combine engine scores, tactical checks and opening names into move labels. |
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
They do not load the extension in a browser.

## Screenshots

The Opera Game analyzed in Brave using a local test board and sidebar:
[AdiNalysis](screenshots/AdiNalysis.png) · [Great move](screenshots/board-great.png) ·
[Knight arrows](screenshots/board-knight.png)

## Version history

Use `main` for installation. Version `0.10.0` renames the extension to
**AdiNalysis** and adds automatic Stockfish analysis for alternative moves and
nested variations without modifying the original review. Version `0.9.1`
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
