// Move classification, v2: win%-based loss with lichess logistic, 7-class ladder,
// and opening-book detection. Still pure logic, no engine dependency.

import { Chess } from './lib/chess.js';

export const CLASSES = {
  best:         { label: 'Best',       sym: '★',  color: '#81b64c' },
  excellent:    { label: 'Excellent',  sym: '✓',  color: '#81b64c' },
  good:         { label: 'Good',       sym: '+',  color: '#95b776' },
  book:         { label: 'Book',       sym: 'B',  color: '#d5a47d' },
  inaccuracy:   { label: 'Inaccuracy', sym: '?!', color: '#f7c631' },
  mistake:      { label: 'Mistake',    sym: '?',  color: '#ffa459' },
  blunder:      { label: 'Blunder',    sym: '??', color: '#fa412d' },
};

export const BAD = ['inaccuracy', 'mistake', 'blunder'];

const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: Infinity };

// Engine eval -> pawns from `white`'s point of view. Mate is ±20.
function pawns(ev, white) {
  if (!ev) return 0;
  if (ev.mate != null) {
    const m = ev.mate > 0 ? 20 : -20;
    return white ? m : -m;
  }
  const cp = Number.isFinite(ev.cp) ? ev.cp : 0;
  return (white ? cp : -cp) / 100;
}

const uciOf = (move) => move.from + move.to + (move.promotion || '');

// epd(fen) — our openings.json is keyed on the first four FEN fields.
export const epd = (fen) => fen.split(' ').slice(0, 4).join(' ');
const boardFen = (fen) => fen.split(' ')[0];

// WintrChess `openings[makeBoardFen(position.board)]`: board placement only,
// no turn/castling/en-passant, and no ply limit. Convert our epd-keyed book
// to board keys once per openings object (later keys win ties, same as
// building their dictionary from the lichess openings table in order).
const boardBookCache = new WeakMap();
function boardBook(openings) {
  if (!openings || typeof openings !== 'object') return null;
  let map = boardBookCache.get(openings);
  if (map) return map;
  map = new Map();
  for (const [key, name] of Object.entries(openings)) {
    map.set(key.split(' ')[0], name);
  }
  boardBookCache.set(openings, map);
  return map;
}

const moverWin = (winWhiteRelative, white) => (white ? winWhiteRelative : 100 - winWhiteRelative);

export function classify(moves, evals, i, openings, marks = []) {
  const move = moves[i];
  const before = evals[i];
  const after = evals[i + 1];
  const white = move.color === 'w';

  // Win probability from the mover's point of view (percent).
  const wb = moverWin(before.win, white);
  const wa = moverWin(after.win, white);
  const loss = Math.max(0, wb - wa); // percent points
  const wpl = loss / 100; // fraction

  const evalAfter = pawns(after, white);
  const uci = uciOf(move);
  const isBest = before.best === uci;
  const lines = (before && before.lines) || [];
  const secondWinWhite = lines[1] && Number.isFinite(lines[1].win) ? lines[1].win : null;

  let cls = null;
  let opening = null;

  // forced: the resulting position has exactly one legal move.
  if (new Chess(move.after).moves({ verbose: true }).length === 1) {
    cls = 'best'; // v2 treats forced as best; separate 'forced' class comes in v3
  }

  // theory: resulting board position is in the opening book.
  if (!cls) {
    const book = boardBook(openings);
    const name = book && book.get(boardFen(move.after));
    if (name) { cls = 'book'; opening = name; }
  }

  if (!cls) {
    // WintrChess `wplClassify` + mate-to-mate, with the top move forced
    // to "best" regardless of the loss number.
    let wplCls;
    if (isBest) {
      wplCls = 'best';
    } else if (
      before.mate != null && after.mate != null &&
      Math.sign(before.mate) === Math.sign(after.mate) && before.mate !== 0
    ) {
      wplCls = Math.abs(after.mate) >= Math.abs(before.mate) ? 'excellent' : 'best';
    } else if (wpl < 0.01) wplCls = 'best';
    else if (wpl < 0.035) wplCls = 'excellent';
    else if (wpl < 0.07) wplCls = 'good'; // their "okay"
    else if (wpl < 0.1) wplCls = 'inaccuracy';
    else if (wpl < 0.2) wplCls = 'mistake';
    else wplCls = 'blunder';

    // v2 has no brilliant/great/critical — those come in v3
    cls = wplCls;
  }

  const acc =
    cls === 'book'
      ? 100
      : Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));

  return {
    cls, loss, wb, wa, acc, opening, bestSan: null,
    to: move.to, from: move.from, piece: move.piece, captured: move.captured || null,
  };
}

// Overall accuracy: average of the arithmetic and harmonic mean.
export function accuracy(marks) {
  if (!marks.length) return null;
  const mean = marks.reduce((a, b) => a + b, 0) / marks.length;
  const harmonic = marks.length / marks.reduce((a, b) => a + 1 / Math.max(b, 1), 0);
  return (mean + harmonic) / 2;
}