# Third-party notices

## Stockfish 17 lite

`engine/stockfish-17-lite-single.js` and its `.wasm` binary are the single-threaded
Stockfish.js build. The loader credits Chess.com, LLC (2025), Stockfish contributors
and Linmiao Xu for the neural network.

- [Stockfish.js source and build instructions](https://github.com/nmrugg/stockfish.js)
- [Stockfish engine source](https://github.com/official-stockfish/Stockfish/tree/sf_17)
- [Bundled GNU GPL v3 license](engine/LICENSE-stockfish.txt)

## chess.js

[`lib/chess.js`](lib/chess.js) handles PGN parsing, positions and legal moves.
Copyright (c) 2025, Jeff Hlywa. [BSD 2-Clause license](lib/LICENSE-chess.js.txt)
· [Source](https://github.com/jhlywa/chess.js)

## Opening names

`openings.json` contains 3,865 entries derived from
[Lichess chess openings](https://github.com/lichess-org/chess-openings) (CC0).

## Chess pieces

`pieces.css` embeds the **cburnett** pieces by Colin M. L. Burnett, via
[Chessground](https://github.com/lichess-org/chessground).
Licensed under [GPL v2 or later](https://www.gnu.org/licenses/old-licenses/gpl-2.0.html).

## Classification references

`classify.js` credits [WintrChess](https://github.com/WintrCat/wintrchess-lib)
for its grading rules. The file documents differences in the trapped-piece check.
