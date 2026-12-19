// Move classification — a faithful port of WintrChess' `classify`
// (WintrCat/wintrchess-lib), so the same game grades the same here as on
// wintrchess.com when both run Stockfish 17 lite at the same depth with
// 2 MultiPV lines.
//
// Order (theirs): forced -> theory -> miss -> win%-loss bands, with the
// brilliant/critical tests applied only when the band says "best":
//
//   best       the engine's top move (or WPL < 1%)
//   excellent  WPL < 3.5%
//   okay       WPL < 7%        (labelled "Good" here, chess.com-style)
//   inaccuracy WPL < 10%
//   mistake    WPL < 20%
//   blunder    otherwise
//
// Win% loss uses the lichess sigmoid (0.00368208), mate = 100%/0%.
//
// Display labels keep chess.com's words where they mean the same thing:
// critical -> "Great", okay -> "Good", theory -> "Book". "Forced" is kept
// as its own class, exactly like theirs.

import { Chess } from './lib/chess.js';

export const CLASSES = {
  brilliant:  { label: 'Brilliant',  sym: '!!', color: '#26c2a3' },
  great:      { label: 'Great',      sym: '!',  color: '#749bbf' },
  forced:     { label: 'Forced',     sym: 'F',  color: '#8e6cc8' },
  best:       { label: 'Best',       sym: '★',  color: '#81b64c' },
  excellent:  { label: 'Excellent',  sym: '✓',  color: '#81b64c' },
  good:       { label: 'Good',       sym: '+',  color: '#95b776' },
  book:       { label: 'Book',       sym: 'B',  color: '#d5a47d' },
  inaccuracy: { label: 'Inaccuracy', sym: '?!', color: '#f7c631' },
  miss:       { label: 'Miss',       sym: '×',  color: '#ff7769' },
  mistake:    { label: 'Mistake',    sym: '?',  color: '#ffa459' },
  blunder:    { label: 'Blunder',    sym: '??', color: '#fa412d' },
};

export const BAD = ['inaccuracy', 'miss', 'mistake', 'blunder'];

const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: Infinity };

// Retained for API compatibility; WintrChess grading has no rating factor.
export function factor(rating) {
  if (rating == null || !Number.isFinite(rating)) return 1.02;
  if (rating < 700) return 1.2;
  if (rating < 1000) return 1.15;
  if (rating < 1200) return 1.1;
  if (rating < 1400) return 1.05;
  if (rating < 1800) return 1.02;
  if (rating < 2200) return 1;
  return 0.8;
}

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

// epd(fen) — our openings.json is keyed on the first four FEN fields;
// WintrChess keys its book on the board field only (see boardBook below).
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

/* ------------------------------------------- SEE / hanging (WintrChess) --- */
// Ported from WintrChess' `evaluateExchange` / `getHangingPieces` /
// `isPieceTrapped` (wintrchess-lib), including the "existing capture"
// accounting: when the move just played captured something, the first
// exchange on a square is credited with that captured value. That is why
// Rxd7-style captures of equal value are not sacrifices under their rules.

const flipTurn = (fen, color) => {
  const p = fen.split(' ');
  if (p[1] !== color && p.length > 3) p[3] = '-'; // ep square is turn-relative
  p[1] = color;
  return p.join(' ');
};

const capturedSquareOf = (m) => {
  if (!m.captured) return null;
  if ((m.flags || '').includes('e')) return m.to[0] + m.from[1];
  return m.to;
};

function withMove(fen, m) {
  const c = new Chess(m.color ? flipTurn(fen, m.color) : fen);
  c.move({ from: m.from, to: m.to, promotion: m.promotion || undefined });
  return c.fen();
}

// Which enemy pieces can possibly capture onto `square`? Pinned pieces are
// filtered out when the per-square legal moves are generated below.
function attackerCandidates(efen, enemy, square, chess, precomputed = null) {
  const candidates = new Set(precomputed || chess.attackers(square, enemy));
  const ep = efen.split(' ')[3];
  if (ep && ep.length === 2) {
    const ef = ep.charCodeAt(0) - 97;
    const er = Number(ep[1]);
    const dir = enemy === 'w' ? 1 : -1;
    const addPawn = (f, r) => {
      if (f < 0 || f > 7 || r < 1 || r > 8) return;
      const sq = FILES[f] + r;
      const p = chess.get(sq);
      if (p && p.color === enemy && p.type === 'p') candidates.add(sq);
    };
    if (ep === square) {
      for (const df of [-1, 1]) addPawn(ef + df, er - dir);
    }
    if (ep[0] === square[0]) {
      for (const df of [-1, 1]) addPawn(ef + df, Number(square[1]));
    }
  }
  // chess.js generates a full move list scanning squares in board order; keep
  // that same ordering because SEE tie-breaks equal-value attackers stably.
  return [...candidates].sort((a, b) => SQUARE_INDEX[a] - SQUARE_INDEX[b]);
}

function isEpVictimSquare(fen, square, enemy) {
  const ep = fen.split(' ')[3];
  return !!(ep && ep.length === 2 && ep[0] === square[0] &&
    square[1] === (enemy === 'w' ? '5' : '4'));
}

// Legal captures onto `square` by the side opposite the victim (WintrChess
// `getAttackerMoves`, enforceLegal: pinned pieces don't count).
function attackerMoves(fen, square, chess = new Chess(fen)) {
  const victim = chess.get(square);
  if (!victim || victim.type === 'k') return [];
  const enemy = victim.color === 'w' ? 'b' : 'w';
  const attackers = chess.attackers(square, enemy);
  if (!attackers.length && !isEpVictimSquare(fen, square, enemy)) return [];
  const efen = flipTurn(fen, enemy);
  const flipped = efen === fen ? chess : new Chess(efen);
  const out = [];
  for (const from of attackerCandidates(efen, enemy, square, flipped, attackers)) {
    for (const m of flipped.moves({ square: from, verbose: true })) {
      if (m.color === enemy && m.captured &&
          (m.to === square || capturedSquareOf(m) === square)) out.push(m);
    }
  }
  return out;
}

const FILES = 'abcdefgh';

// SEE is recomputed for the same positions many times while grading and
// explaining a game (trapped-piece escapes, sacrifice tests, ...). Both
// caches are pure LRU lookups keyed on every input and bounded so a long
// review evicts oldest entries instead of flushing everything at once.
export const SEE_CACHE_MAX = 6000;
const seeCache = new Map();
const hangingCache = new Map();

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, value, max = SEE_CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    // Evict oldest entries smoothly instead of clearing the entire cache.
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** @returns {{ size: number, hangingSize: number, max: number }} */
export function cacheStats() {
  return { size: seeCache.size, hangingSize: hangingCache.size, max: SEE_CACHE_MAX };
}

// WintrChess `evaluateExchange(position, square, { move })`.
// `playedMove` is the move just played on this position (or null); its
// capture, if any, is the "existing capture" credited at depth 0.
export function evaluateExchange(fen, square, playedMove = null, initialChess = null) {
  const key = `${fen}|${square}|${playedMove && playedMove.captured ? playedMove.captured : ''}|${
    playedMove && playedMove.promotion ? playedMove.promotion : ''}`;
  const hit = lruGet(seeCache, key);
  if (hit !== undefined) return hit;
  let posFen = fen;
  let posChess = initialChess || null;
  const captures = [];
  let initialAttackerMoves = null;
  const existingCapture = playedMove && playedMove.captured ? playedMove : null;

  function rec(sq, moveCtx, depth) {
    const chess = posChess || new Chess(posFen);
    const victim = chess.get(sq);
    if (!victim) return 0;
    const atk = attackerMoves(posFen, sq, chess);
    if (initialAttackerMoves == null) initialAttackerMoves = atk;
    if (!atk.length) return 0;
    atk.sort((a, b) => VAL[a.piece] - VAL[b.piece]);
    const lva = atk[0];
    posFen = withMove(posFen, lva);
    posChess = null;
    captures.push(lva);
    const victimVal = moveCtx && moveCtx.promotion ? VAL.p : VAL[victim.type];
    const value =
      victimVal -
      (depth === 0 && existingCapture ? VAL[existingCapture.captured] : 0) -
      rec(lva.to, lva, depth + 1);
    // forceFirst defaults to true in WintrChess.
    return depth === 0 ? value : Math.max(0, value);
  }

  const evaluation = rec(square, existingCapture, 0);
  const result = { evaluation, captures, initialAttackerMoves: initialAttackerMoves || [] };
  lruSet(seeCache, key, result);
  return result;
}

// Bare SEE value, kept for callers/tests that don't need the exchange detail.
export function see(fen, square, playedMove = null) {
  return evaluateExchange(fen, square, playedMove).evaluation;
}

const SQUARES = [];
for (let r = 8; r >= 1; r--) for (const f of 'abcdefgh') SQUARES.push(f + r);
const SQUARE_INDEX = Object.fromEntries(SQUARES.map((sq, i) => [sq, i]));

// WintrChess `getHangingPieces`: pieces of `color` losing at least `min`
// pawns by exchange on their square.
export function hangingPieces(fen, color, min = 2, playedMove = null, onlySquares = null, sharedChess = null) {
  const key = onlySquares
    ? null
    : `${fen}|${color}|${min}|${playedMove && playedMove.captured ? playedMove.captured : ''}|${
      playedMove && playedMove.promotion ? playedMove.promotion : ''}`;
  if (key) {
    const hit = lruGet(hangingCache, key);
    if (hit !== undefined) return hit;
  }
  const chess = sharedChess || new Chess(fen);
  const out = [];
  for (const sq of onlySquares || SQUARES) {
    const p = chess.get(sq);
    if (!p || p.color !== color) continue;
    // Upper bound: depth-0 SEE can never exceed the victim's own value.
    if (VAL[p.type] < min) continue;
    const exchange = evaluateExchange(fen, sq, playedMove, chess);
    if (exchange.evaluation < min) continue;
    out.push({ square: sq, type: p.type, evaluation: exchange.evaluation, exchange });
  }
  if (key) lruSet(hangingCache, key, out);
  return out;
}

// WintrChess `isPieceTrapped(position, square, opts)`. One deliberate
// deviation: their mate check generates the opponent's replies from the
// pre-escape position and plays them on the escape position; we generate
// replies in the escape position itself, which is what the comment says
// the check is for ("moves that allow a checkmate from the opponent").
export function isPieceTrapped(fen, square, opts = {}, sharedChess = null) {
  const baseChess = sharedChess || new Chess(fen);
  const piece = baseChess.get(square);
  if (!piece) return false;
  const posFen = flipTurn(fen, piece.color);
  const posChess = posFen === fen ? baseChess : new Chess(posFen);
  const diffAttacks = opts.diffAttacks ?? true;
  const transitive = opts.transitiveAttackCheck ?? true;
  const mateCheck = opts.mateCheck ?? true;
  const minLoss = opts.minimumMaterialLoss ?? 2;
  const playedMove = opts.move || null;

  const currentHanging = hangingPieces(posFen, piece.color, minLoss, playedMove, null, posChess);
  const curSq = new Set(currentHanging.map((h) => h.square));
  if (!curSq.has(square)) return false;

  // Temporarily flipping the turn to test escapes can expose the opposing
  // king. Capturing it would produce an invalid FEN, not a legal escape.
  const moves = posChess.moves({ square, verbose: true }).filter(m => m.captured !== 'k');
  return moves.every((m) => {
    const esc = withMove(posFen, m);
    if (mateCheck) {
      const escChess = new Chess(esc);
      // chess.js already appends '#' to SAN for every checkmating reply, avoiding
      // constructing a new Chess instance for every non-mating reply.
      const replies = escChess.moves({ verbose: true });
      if (replies.some((r) => r.san.endsWith('#'))) return true;
      const after = hangingPieces(esc, piece.color, minLoss, m, null, escChess);
      return diffAttacks
        ? after.some((h) => (transitive ? !curSq.has(h.square) : h.square === m.to))
        : after.length > 0;
    }
    const after = hangingPieces(esc, piece.color, minLoss, m);
    return diffAttacks
      ? after.some((h) => (transitive ? !curSq.has(h.square) : h.square === m.to))
      : after.length > 0;
  });
}

/* ------------------------------------------------------------ grading --- */

// WintrChess `WINNING_WP = getWinPercent({ type: "cp", value: 700 })`.
const WINNING_WP = 100 / (1 + Math.exp(-0.00368208 * 700)); // 92.93
const CRITICAL_GAP = 0.085; // fraction, between top move and 2nd top

const moverWin = (winWhiteRelative, white) => (white ? winWhiteRelative : 100 - winWhiteRelative);

// WintrChess `isMoveImportant(prev, current)`.
function isMoveImportant(move, secondWinWhite, white, wa) {
  // Moves required to escape check cannot be important.
  if (new Chess(move.before).isCheck()) return false;
  // Sacrificing more than you gain from promotion doesn't count.
  if (move.promotion === 'q') return false;
  // Still super winning after the played move.
  if (wa >= WINNING_WP) return false;
  // Still winning even if the found move hadn't been played.
  if (secondWinWhite != null && moverWin(secondWinWhite, white) >= WINNING_WP) return false;
  return true;
}

// WintrChess `evaluateBrilliantMove` (only called for "best" moves).
function isBrilliantWintr(move, white, evalAfterPawns, secondWinWhite, wa) {
  if (!isMoveImportant(move, secondWinWhite, white, wa)) return false;
  // Brilliants cannot leave you in a bad position.
  if (evalAfterPawns < 0) return false;

  const hanging = hangingPieces(move.after, move.color, 2, move);
  if (!hanging.length) return false;

  const prevHanging = hangingPieces(move.before, move.color, 2, null);
  const sum = (a) => a.reduce((s, x) => s + x.evaluation, 0);
  if (sum(hanging) < sum(prevHanging)) return false;

  // If taking a sacrificed piece creates a >= threat for the taker
  // (or allows mate in 1), the move is not brilliant ("danger levels").
  const dangerLevels = hanging.every((sacked) =>
    sacked.exchange.initialAttackerMoves.every((attack) => {
      const attackFen = withMove(move.after, attack);
      const replies = new Chess(attackFen).moves({ verbose: true });
      if (replies.some((r) => new Chess(withMove(attackFen, r)).isCheckmate())) return true;
      const minLoss = Math.max(2, sacked.evaluation - 1);
      return hangingPieces(attackFen, attack.color, minLoss, null).length > 0;
    })
  );
  if (dangerLevels) return false;

  // Desperado: the moved piece was already trapped.
  if (isPieceTrapped(move.before, move.from)) return false;

  // Every hanging piece is trapped anyway (or the move untrapped one).
  const allTrapped = hanging.every((h) =>
    isPieceTrapped(move.after, h.square, { diffAttacks: false, move })
  );
  if (allTrapped) return false;

  return true;
}

// WintrChess `isMoveCritical` (only called for "best" moves).
function isCriticalWintr(move, white, secondWinWhite, wb, wa) {
  if (secondWinWhite == null) return false;
  if (!isMoveImportant(move, secondWinWhite, white, wa)) return false;
  // A critical move cannot be a capture of free material.
  if (move.captured) {
    const capSq = capturedSquareOf(move);
    if (capSq && evaluateExchange(move.before, capSq, null).evaluation > 0) return false;
  }
  const secondLoss = Math.max(0, wb - moverWin(secondWinWhite, white)) / 100;
  return secondLoss >= CRITICAL_GAP;
}

export function classify(moves, evals, i, openings, marks = [], ratings = {}, previous = marks[i - 1]) {
  const move = moves[i];
  const before = evals[i];
  const after = evals[i + 1];
  const white = move.color === 'w';

  // Win probability from the mover's point of view (percent).
  const wb = moverWin(before.win, white);
  const wa = moverWin(after.win, white);
  const loss = Math.max(0, wb - wa); // percent points
  const wpl = loss / 100; // fraction, WintrChess units

  const evalAfter = pawns(after, white);
  const uci = uciOf(move);
  const isBest = before.best === uci;
  const lines = (before && before.lines) || [];
  const secondWinWhite = lines[1]?.win ?? before.secondWin ?? null;

  let cls = null;
  let opening = null;

  // forced: the resulting position has exactly one legal move.
  if (new Chess(move.after).moves({ verbose: true }).length === 1) {
    cls = 'forced';
  }

  // theory: resulting board position is in the opening book.
  if (!cls) {
    const book = boardBook(openings);
    const name = book && book.get(boardFen(move.after));
    if (name) { cls = 'book'; opening = name; }
  }

  // miss: previous move (by the opponent) lost >= 10%, and this move loses
  // 70-140% of that gift.
  if (!cls && previous) {
    const prevLoss = (previous.loss || 0) / 100;
    if (prevLoss >= 0.1 && wpl >= prevLoss * 0.7 && wpl < prevLoss * 1.4) {
      cls = 'miss';
    }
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

    if (wplCls === 'best') {
      if (isBrilliantWintr(move, white, evalAfter, secondWinWhite, wa)) {
        wplCls = 'brilliant';
      } else if (isCriticalWintr(move, white, secondWinWhite, wb, wa)) {
        wplCls = 'great'; // their "critical"
      }
    }
    cls = wplCls;
  }

  const acc =
    ['book', 'forced', 'best', 'brilliant', 'great'].includes(cls)
      ? 100
      : Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669));

  return {
    cls, loss, wb, wa, acc, opening, bestSan: null,
    to: move.to, from: move.from, piece: move.piece, captured: move.captured || null,
  };
}

// Overall accuracy: average of the arithmetic and harmonic mean, which
// punishes a single disaster more than a plain mean does.
export function accuracy(marks) {
  if (!marks.length) return null;
  const mean = marks.reduce((a, b) => a + b, 0) / marks.length;
  const harmonic = marks.length / marks.reduce((a, b) => a + 1 / Math.max(b, 1), 0);
  return (mean + harmonic) / 2;
}
