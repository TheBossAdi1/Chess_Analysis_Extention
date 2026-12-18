// Conservative positional pattern detection.
//
// Positional features are easy to over-claim, so each detector here only
// reports a concrete, checkable delta caused by the played move (a piece
// leaving its home square, a file losing its last pawn, a pawn becoming
// isolated, a king stepping toward the centre in an endgame, ...). The
// explanation layer treats these as supporting context, never as proof of
// an engine evaluation on their own.

import { Chess, SQUARES } from './lib/chess.js';
import {
  VALUE, fileOf, rankOf, squareOf, opposite, findKing, captureGain, moverWin,
} from './tactics.js';

const FILES = 'abcdefgh';
const CENTER = ['d4', 'e4', 'd5', 'e5'];
const HOME = {
  n: { w: ['b1', 'g1'], b: ['b8', 'g8'] },
  b: { w: ['c1', 'f1'], b: ['c8', 'f8'] },
};

export const flipTurn = (fen, color) => {
  const p = fen.split(' ');
  if (p[1] !== color && p.length > 3) p[3] = '-';
  p[1] = color;
  return p.join(' ');
};

export function fullmoveOf(fen) {
  const n = Number(fen.split(' ')[5]);
  return Number.isFinite(n) ? n : 1;
}

/* --------------------------------------------------------------- basics --- */

export function legalMobility(fen, color) {
  try {
    const f = fen.split(' ')[1] === color ? fen : flipTurn(fen, color);
    return new Chess(f).moves().length;
  } catch (_) {
    return 0;
  }
}

export function castlingOptions(fen, color) {
  try {
    const f = fen.split(' ')[1] === color ? fen : flipTurn(fen, color);
    const moves = new Chess(f).moves({ verbose: true });
    const out = [];
    if (moves.some((m) => m.flags.includes('k'))) out.push('kingside');
    if (moves.some((m) => m.flags.includes('q'))) out.push('queenside');
    return out;
  } catch (_) {
    return [];
  }
}

export function castlingRightsOf(fen, color) {
  const field = fen.split(' ')[2] || '-';
  return color === 'w'
    ? { k: field.includes('K'), q: field.includes('Q') }
    : { k: field.includes('k'), q: field.includes('q') };
}

export function centerControl(fen, color) {
  const chess = new Chess(fen);
  const controlled = CENTER.filter((sq) => chess.attackers(sq, color).length > 0);
  const pawns = [];
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (p && p.color === color && p.type === 'p' && (sq[0] === 'd' || sq[0] === 'e')) {
      if (color === 'w' ? rankOf(sq) >= 4 : rankOf(sq) <= 5) pawns.push(sq);
    }
  }
  return { controlled, pawns };
}

/* ---------------------------------------------------------- development --- */

export function detectDevelopment(ctx) {
  const { move, color } = ctx;
  if (fullmoveOf(ctx.fen) > 10) return null;
  if (move.piece !== 'n' && move.piece !== 'b') return null;
  const homes = HOME[move.piece][color];
  if (!homes.includes(move.from)) return null;
  if (homes.includes(move.to)) return null;
  const center = centerControl(ctx.afterFen, color).controlled.length -
    centerControl(ctx.fen, color).controlled.length;
  return {
    kind: 'development',
    piece: move.piece,
    from: move.from,
    to: move.to,
    gainedCenter: Math.max(0, center),
  };
}

export function detectCastling(ctx) {
  const flags = ctx.move.flags || '';
  if (!flags.includes('k') && !flags.includes('q')) return null;
  return {
    kind: 'castling',
    side: flags.includes('k') ? 'kingside' : 'queenside',
    kingTo: ctx.afterFen && ctx.move.to,
    piece: 'king',
  };
}

// Moving king or rook from a home square while castling was still
// available forfeits the right to castle.
export function detectCastlingLoss(ctx) {
  const { move, color } = ctx;
  if ((move.flags || '').includes('k') || (move.flags || '').includes('q')) return null;
  const available = castlingOptions(ctx.fen, color);
  if (!available.length) return null;
  const rightsBefore = castlingRightsOf(ctx.fen, color);
  const rightsAfter = castlingRightsOf(ctx.afterFen, color);
  const lost = [];
  if (rightsBefore.k && !rightsAfter.k) lost.push('kingside');
  if (rightsBefore.q && !rightsAfter.q) lost.push('queenside');
  if (!lost.length) return null;
  // Only count it when a right was actually usable (not merely nominal).
  const usable = lost.filter((side) => available.includes(side));
  if (!usable.length) return null;
  return { kind: 'castling-loss', lost: usable };
}

/* ---------------------------------------------------------- central play --- */

// Only cite concrete central control: a pawn occupying d4/e4/d5/e5, or a
// piece that moves into the centre / attacks at least two central squares
// from its new square when it did not before.
export function detectCenterControl(ctx) {
  const { move, color } = ctx;
  const after = new Chess(ctx.afterFen);
  const before = new Chess(ctx.fen);
  const newCenterPawn = move.piece === 'p' && CENTER.includes(move.to);
  if (newCenterPawn) {
    return { kind: 'center', pawn: true, square: move.to, added: [move.to] };
  }
  if (CENTER.includes(move.to)) {
    return { kind: 'center', pawn: false, square: move.to, added: [move.to] };
  }
  if (move.piece === 'p') return null;
  const count = (chess, sq) => CENTER.filter((c) =>
    chess.attackers(c, color).includes(sq)
  ).length;
  const beforeCount = count(before, move.from);
  const afterCount = count(after, move.to);
  if (afterCount >= 2 && afterCount > beforeCount) {
    const squares = CENTER.filter((c) => after.attackers(c, color).includes(move.to));
    return { kind: 'center', pawn: false, square: move.to, added: squares };
  }
  return null;
}

export function detectMobility(ctx) {
  if (ctx.move.captured) return null;
  // In check, the side to move only has evasions, so comparing "legal moves
  // if this side moved again" before/after would massively overstate the
  // freedom gained by simply answering the check.
  if (new Chess(ctx.fen).isCheck()) return null;
  const before = legalMobility(ctx.fen, ctx.color);
  const after = legalMobility(ctx.afterFen, ctx.color);
  const delta = after - before;
  if (delta >= 4) return { kind: 'mobility', before, after, delta };
  if (delta <= -4) return { kind: 'mobility-loss', before, after, delta };
  return null;
}

/* ----------------------------------------------------------- pawns/files --- */

export function pawnFacts(fen, color) {
  const chess = new Chess(fen);
  const files = Array.from({ length: 8 }, () => []);
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (p && p.color === color && p.type === 'p') files[fileOf(sq)].push(rankOf(sq));
  }
  const isolated = [];
  const doubled = [];
  for (let f = 0; f < 8; f++) {
    const ranks = files[f];
    if (!ranks.length) continue;
    if (ranks.length > 1) doubled.push({ file: FILES[f], count: ranks.length });
    const left = f > 0 ? files[f - 1].length : 0;
    const right = f < 7 ? files[f + 1].length : 0;
    if (!left && !right) isolated.push({ file: FILES[f], ranks: [...ranks] });
  }
  return { files, isolated, doubled };
}

function isoFiles(facts) {
  return new Set(facts.isolated.map((p) => p.file));
}

// Moving a pawn out of a doubled/isolated pair, or into one.
export function detectPawnStructure(ctx) {
  if (ctx.move.piece !== 'p' || ctx.move.promotion) return null;
  const before = pawnFacts(ctx.fen, ctx.color);
  const after = pawnFacts(ctx.afterFen, ctx.color);
  const created = after.isolated.filter((p) => !isoFiles(before).has(p.file));
  // A file only counts as relieved while it still has a pawn; a pawn that
  // simply left the file (or promoted) is not a repaired structure.
  const relieved = before.isolated.filter((p) =>
    !isoFiles(after).has(p.file) && after.files[FILES.indexOf(p.file)].length > 0);
  const newDoubled = after.doubled.filter((d) =>
    d.file === ctx.move.to[0] && !before.doubled.some((b) => b.file === d.file)
  );
  return {
    kind: 'pawn-structure',
    isolatedCreated: created,
    isolatedRelieved: relieved,
    doubledCreated: newDoubled,
  };
}

// Does an enemy pawn attack `square`? Pawns capture diagonally forward.
export function attackedByPawn(fen, square, byColor) {
  const chess = new Chess(fen);
  const f = fileOf(square);
  const r = rankOf(square);
  const fromRank = byColor === 'w' ? r - 1 : r + 1;
  if (fromRank < 1 || fromRank > 8) return false;
  for (const df of [-1, 1]) {
    const nf = f + df;
    if (nf < 0 || nf > 7) continue;
    const p = chess.get(squareOf(nf, fromRank));
    if (p && p.color === byColor && p.type === 'p') return true;
  }
  return false;
}

// Backward pawn: its neighbouring pawns are all further advanced, the
// square in front of it is controlled by an enemy pawn, and no own pawn
// can support it.
export function backwardPawns(fen, color) {
  const chess = new Chess(fen);
  const enemy = opposite(color);
  const out = [];
  const dir = color === 'w' ? 1 : -1;
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (!p || p.color !== color || p.type !== 'p') continue;
    const f = fileOf(sq);
    const r = rankOf(sq);
    let neighbours = 0;
    let allAhead = true;
    for (const df of [-1, 1]) {
      const nf = f + df;
      if (nf < 0 || nf > 7) continue;
      for (let rr = 1; rr <= 8; rr++) {
        const q = chess.get(squareOf(nf, rr));
        if (!q || q.color !== color || q.type !== 'p') continue;
        neighbours++;
        // A neighbour "ahead" is further toward the promotion rank.
        if (color === 'w' ? rr <= r : rr >= r) allAhead = false;
      }
    }
    if (!neighbours || !allAhead) continue;
    const advanceRank = r + dir;
    if (advanceRank < 1 || advanceRank > 8) continue;
    const advanceSq = squareOf(f, advanceRank);
    if (!attackedByPawn(fen, advanceSq, enemy)) continue;
    // A friendly pawn supports this pawn from diagonally behind it.
    const supportRank = r - dir;
    let support = false;
    if (supportRank >= 1 && supportRank <= 8) {
      for (const df of [-1, 1]) {
        const nf = f + df;
        if (nf < 0 || nf > 7) continue;
        const q = chess.get(squareOf(nf, supportRank));
        if (q && q.color === color && q.type === 'p') support = true;
      }
    }
    if (!support) out.push({ square: sq, file: sq[0], rank: r });
  }
  return out;
}

export function detectBackwardPawn(ctx) {
  if (ctx.move.piece !== 'p') return null;
  const before = new Set(backwardPawns(ctx.fen, ctx.color).map((p) => p.file));
  const now = backwardPawns(ctx.afterFen, ctx.color).filter((p) => !before.has(p.file));
  if (!now.length) return null;
  return { kind: 'backward-pawn', pawns: now };
}

export function openFiles(fen, color) {
  const chess = new Chess(fen);
  const own = Array(8).fill(false);
  const enemy = Array(8).fill(false);
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (p && p.type === 'p') (p.color === color ? own : enemy)[fileOf(sq)] = true;
  }
  const open = [];
  const semi = [];
  for (let f = 0; f < 8; f++) {
    if (!own[f] && !enemy[f]) open.push(FILES[f]);
    else if (!own[f] && enemy[f]) semi.push(FILES[f]);
  }
  return { open, semi };
}

export function detectOpenFile(ctx) {
  const { move, color } = ctx;
  const before = openFiles(ctx.fen, color);
  const after = openFiles(ctx.afterFen, color);
  if (move.piece === 'r' || move.piece === 'q') {
    const file = move.to[0];
    if (move.from[0] !== file) {
      if (after.open.includes(file) && !before.open.includes(file)) {
        return { kind: 'open-file', file, piece: move.piece, full: true };
      }
      if (after.open.includes(file) || after.semi.includes(file)) {
        return { kind: 'open-file', file, piece: move.piece, full: after.open.includes(file) };
      }
    }
  }
  if (move.piece === 'p') {
    const file = move.from[0];
    if (after.open.includes(file) && !before.open.includes(file)) {
      return { kind: 'open-file', file, piece: 'pawn', opened: true, full: true };
    }
    if (after.semi.includes(file) && !before.semi.includes(file)) {
      return { kind: 'open-file', file, piece: 'pawn', opened: true, full: false };
    }
  }
  return null;
}

/* ------------------------------------------------------------- outposts --- */

export function enemyPawnCanAttack(fen, square, byColor) {
  // Can a pawn of byColor ever attack `square` by advancing? Pawns capture
  // diagonally forward, so only pawns on adjacent files and behind the
  // square (from their own direction) can get there.
  const chess = new Chess(fen);
  const f = fileOf(square);
  const r = rankOf(square);
  for (const df of [-1, 1]) {
    const nf = f + df;
    if (nf < 0 || nf > 7) continue;
    for (let rr = 1; rr <= 8; rr++) {
      const p = chess.get(squareOf(nf, rr));
      if (!p || p.color !== byColor || p.type !== 'p') continue;
      if (byColor === 'w' ? rr < r : rr > r) return true;
    }
  }
  return false;
}

export function detectOutpost(ctx) {
  const { move, color } = ctx;
  if (move.piece !== 'n' && move.piece !== 'b') return null;
  const rank = rankOf(move.to);
  if (color === 'w' ? rank < 4 || rank > 6 : rank < 3 || rank > 5) return null;
  if (attackedByPawn(ctx.afterFen, move.to, opposite(color)) ||
      enemyPawnCanAttack(ctx.afterFen, move.to, opposite(color))) return null;
  const after = new Chess(ctx.afterFen);
  const defenders = after.attackers(move.to, color);
  const pawnDefends = defenders.some((sq) => {
    const p = after.get(sq);
    return p && p.type === 'p';
  });
  if (!pawnDefends) return null;
  return { kind: 'outpost', piece: move.piece, square: move.to, pawnDefended: true };
}

/* ------------------------------------------------------- rooks / bishops --- */

export function detectRookActivity(ctx) {
  const { move, color } = ctx;
  if (move.piece !== 'r') return null;
  const after = new Chess(ctx.afterFen);
  const seventh = color === 'w' ? 7 : 2;
  if (rankOf(move.to) === seventh) {
    return { kind: 'rook', reason: 'seventh', square: move.to };
  }
  const files = openFiles(ctx.afterFen, color);
  if (files.open.includes(move.to[0]) || files.semi.includes(move.to[0])) {
    return { kind: 'rook', reason: 'open-file', file: move.to[0], square: move.to };
  }
  if (after.isCheck()) {
    return { kind: 'rook', reason: 'check', square: move.to };
  }
  return null;
}

export function bishopCount(fen, color) {
  const chess = new Chess(fen);
  let n = 0;
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (p && p.color === color && p.type === 'b') n++;
  }
  return n;
}

export function detectBishopPair(ctx) {
  const mineBefore = bishopCount(ctx.fen, ctx.color);
  const mineAfter = bishopCount(ctx.afterFen, ctx.color);
  const oppBefore = bishopCount(ctx.fen, ctx.opp);
  const oppAfter = bishopCount(ctx.afterFen, ctx.opp);
  if (mineAfter >= 2 && oppAfter <= 1 && (oppBefore >= 2 || ctx.move.captured === 'b')) {
    return { kind: 'bishop-pair', gained: true };
  }
  if (mineBefore >= 2 && mineAfter <= 1 && oppAfter >= 2) {
    return { kind: 'bishop-pair', gained: false };
  }
  return null;
}

// Captures that simplify while ahead, or lose material in the exchange.
export function detectExchange(ctx) {
  if (!ctx.move.captured) return null;
  const cg = captureGain(ctx);
  if (!cg) return null;
  const win = moverWin(ctx.after, ctx.color);
  if (cg.gain >= 0 && VALUE[ctx.move.piece] >= VALUE[ctx.move.captured] &&
      win != null && win >= 55) {
    return { kind: 'exchange', favorable: true, piece: ctx.move.piece, captured: ctx.move.captured, gain: cg.gain };
  }
  if (cg.gain <= -2) {
    return { kind: 'exchange', favorable: false, piece: ctx.move.piece, captured: ctx.move.captured, gain: cg.gain };
  }
  return null;
}

/* -------------------------------------------------------------- kings --- */

export function shieldSquares(kingSq, color) {
  // Three pawn squares in front of a castled king.
  const out = [];
  const home = color === 'w' ? 1 : 8;
  if (rankOf(kingSq) !== home) return out;
  const dir = color === 'w' ? 1 : -1;
  const f = fileOf(kingSq);
  for (const df of [-1, 0, 1]) {
    const nf = f + df;
    if (nf < 0 || nf > 7) continue;
    out.push(squareOf(nf, home + dir));
  }
  return out;
}

export function pawnShield(fen, kingSq, color) {
  const chess = new Chess(fen);
  const out = [];
  for (const sq of shieldSquares(kingSq, color)) {
    const p = chess.get(sq);
    if (p && p.color === color && p.type === 'p') out.push(sq);
  }
  return out;
}

export function detectKingSafety(ctx) {
  const { move, color } = ctx;
  if (move.piece !== 'p') return null;
  if (fullmoveOf(ctx.fen) > 40) return null;
  const before = new Chess(ctx.fen);
  const kingSq = findKing(before, color);
  if (!kingSq) return null;
  const home = color === 'w' ? 1 : 8;
  if (rankOf(kingSq) !== home) return null;
  const shield = pawnShield(ctx.fen, kingSq, color);
  if (!shield.includes(move.from)) return null;
  // Castled position: king tucked on g/c file (or f/b if no rights left).
  const kf = fileOf(kingSq);
  const castled = (kf === 6 && kingSq[0] === 'g') || (kf === 2 && kingSq[0] === 'c') || kf >= 5 || kf <= 2;
  if (!castled) return null;
  const enemy = opposite(color);
  const oppHasQueen = SQUARES.some((sq) => {
    const p = before.get(sq);
    return p && p.color === enemy && p.type === 'q';
  });
  if (!oppHasQueen) return null;
  return {
    kind: 'king-shield',
    weakened: true,
    pawn: move.from,
    to: move.to,
    king: kingSq,
  };
}

export function materialPoints(fen) {
  const chess = new Chess(fen);
  let total = 0;
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (p && p.type !== 'p' && p.type !== 'k') total += VALUE[p.type];
  }
  return total;
}

export function isEndgame(fen) {
  return materialPoints(fen) <= 14;
}

export function detectKingActivity(ctx) {
  if (ctx.move.piece !== 'k') return null;
  if ((ctx.move.flags || '').includes('k') || (ctx.move.flags || '').includes('q')) return null;
  if (!isEndgame(ctx.afterFen)) return null;
  const before = new Chess(ctx.fen);
  const after = new Chess(ctx.afterFen);
  const kingBefore = findKing(before, ctx.color);
  if (!kingBefore) return null;
  // Chebyshev-ish distance to the four central squares.
  const centerDist = (sq) => Math.max(Math.abs(fileOf(sq) - 3.5), Math.abs(rankOf(sq) - 4.5));
  const improved = centerDist(ctx.move.to) <= centerDist(kingBefore) - 0.5 ||
    (ctx.color === 'w' ? rankOf(ctx.move.to) > rankOf(kingBefore) : rankOf(ctx.move.to) < rankOf(kingBefore));
  if (!improved) return null;
  return { kind: 'king-activity', from: kingBefore, to: ctx.move.to };
}

/* ---------------------------------------------------- aggregate (facts) --- */

export function positionalFacts(ctx) {
  const development = detectDevelopment(ctx);
  const castling = detectCastling(ctx);
  const castlingLoss = detectCastlingLoss(ctx);
  const center = detectCenterControl(ctx);
  const mobility = detectMobility(ctx);
  const pawns = detectPawnStructure(ctx);
  const backward = detectBackwardPawn(ctx);
  const openFile = detectOpenFile(ctx);
  const outpost = detectOutpost(ctx);
  const rook = detectRookActivity(ctx);
  const bishopPair = detectBishopPair(ctx);
  const kingSafety = detectKingSafety(ctx);
  const kingActivity = detectKingActivity(ctx);
  const exchange = detectExchange(ctx);
  return {
    development, castling, castlingLoss, center, mobility, pawns,
    backward, openFile, outpost, rook, bishopPair, kingSafety, kingActivity, exchange,
  };
}
