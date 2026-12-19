// Evidence-based tactical pattern detection.
//
// Every detector is a pure function of real positions (and, where marked,
// of the engine's principal variation). Geometry alone can describe what is
// on the board — a piece is attacked, two pieces sit on one ray — but a
// claim that a pattern *explains* the evaluation must be validate-able:
// SEE / legal moves establish material facts, and the Stockfish PV
// establishes concrete continuations. Nothing here talks to an engine or
// changes the position; explain.js decides which findings are relevant.

import { Chess, SQUARES } from './lib/chess.js';
import { evaluateExchange, hangingPieces, isPieceTrapped } from './classify.js';

export const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
export const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
export const SIDE = { w: 'White', b: 'Black' };

export const opposite = (c) => (c === 'w' ? 'b' : 'w');
export const sideName = (c) => SIDE[c];
export const ownerName = (c) => (c === 'w' ? "White's" : "Black's");

const FILES = 'abcdefgh';
export const fileOf = (sq) => FILES.indexOf(sq[0]);
export const rankOf = (sq) => Number(sq[1]);
export const squareOf = (f, r) => FILES[f] + r;
export const onBoard = (f, r) => f >= 0 && f < 8 && r >= 1 && r <= 8;
export const rankText = (n) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`);

const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const SLIDER_DIRS = { r: ORTHO, b: DIAG, q: [...ORTHO, ...DIAG] };

export function capturedSquareOf(move) {
  if (!move || !move.captured) return null;
  return (move.flags || '').includes('e') ? move.to[0] + move.from[1] : move.to;
}

export function playUci(chess, uci) {
  if (typeof uci !== 'string' || uci.length < 4) return null;
  try {
    return chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci[4] || undefined,
    });
  } catch (_) {
    return null;
  }
}

export function moveFromUci(fen, uci) {
  try {
    return playUci(new Chess(fen), uci);
  } catch (_) {
    return null;
  }
}

// Replay UCI strings on a real board. Stops at the first illegal token
// instead of guessing what the engine meant.
export function replay(fen, ucis, limit = 8) {
  if (!Array.isArray(ucis)) return [];
  const chess = new Chess(fen);
  const out = [];
  for (const uci of ucis.slice(0, limit)) {
    const m = playUci(chess, typeof uci === 'string' ? uci : uci.lan || uci.uci);
    if (!m) break;
    out.push(m);
  }
  return out;
}

export function findKing(chess, color) {
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (p && p.type === 'k' && p.color === color) return sq;
  }
  return null;
}

export function moverWin(evaluation, color) {
  if (!evaluation || !Number.isFinite(evaluation.win)) return null;
  return color === 'w' ? evaluation.win : 100 - evaluation.win;
}

export function mateFor(evaluation, color) {
  if (!evaluation || evaluation.mate == null) return false;
  return evaluation.mate > 0 ? color === 'w' : color === 'b';
}

/**
 * Return a read-only Chess instance for `fen`, reusing `shared` when supplied.
 * Callers must NEVER mutate the returned instance.
 * @param {string} fen
 * @param {Chess|null|undefined} shared
 * @returns {Chess}
 */
export function readBoard(fen, shared) {
  return shared || new Chess(fen);
}

const contextBoards = new WeakMap();

/**
 * Return the read-only pre-move (`'before'`) or post-move (`'after'`) Chess
 * instance cached on `ctx`, lazily constructing one for plain contexts.
 * @param {Object} ctx
 * @param {'before'|'after'} which
 * @returns {Chess}
 */
export function ctxBoard(ctx, which) {
  const before = which === 'before';
  const own = before ? ctx.beforeChess : ctx.afterChess;
  if (own) return own;
  // Plain or frozen caller-owned contexts can also reuse boards.
  let cached = contextBoards.get(ctx);
  if (!cached) contextBoards.set(ctx, cached = {});
  return cached[which] ??= new Chess(before ? ctx.fen : ctx.afterFen);
}

export function buildContext(fen, moveOrUci, before = null, after = null, prevMove = null, sharedBefore = null) {
  const move = typeof moveOrUci === 'string' ? moveFromUci(fen, moveOrUci) : moveOrUci;
  if (!move) return null;
  const afterFen = move.after;
  const beforeChess = sharedBefore || new Chess(fen);
  const afterChess = new Chess(afterFen);
  return {
    fen,
    afterFen,
    beforeChess,
    afterChess,
    move,
    before: before || null,
    after: after || null,
    color: move.color,
    opp: opposite(move.color),
    prevMove: prevMove || null,
    afterPv: replay(afterFen, after?.pv, 8),
    beforePv: replay(fen, before?.pv, 8),
  };
}

/* ------------------------------------------------------------ material --- */

export function hanging(fen, color, playedMove = null, min = 2, sharedChess = null) {
  return hangingPieces(fen, color, min, playedMove, null, sharedChess).map((h) => ({
    square: h.square,
    type: h.type,
    value: VALUE[h.type],
    evaluation: h.evaluation,
    attackers: [...((h.exchange && h.exchange.initialAttackerMoves) || [])]
      .sort((a, b) => VALUE[a.piece] - VALUE[b.piece]),
  }));
}

// Net material won by the played capture itself (SEE from the capturer's
// point of view, including any recapture sequence). Includes en passant.
export function captureGain(ctx) {
  if (!ctx.move.captured) return null;
  const square = capturedSquareOf(ctx.move);
  const evaluation = evaluateExchange(ctx.fen, square, null, ctxBoard(ctx, 'before')).evaluation;
  return { square, type: ctx.move.captured, gain: evaluation };
}

// After the played move: which of the mover's pieces are left en prise?
// `fresh` restricts to pieces that weren't already hanging before the move
// (or the piece that just moved).
export function ownHanging(ctx, min = 2) {
  const now = hanging(ctx.afterFen, ctx.color, ctx.move, min, ctxBoard(ctx, 'after'));
  const before = new Set(
    hangingPieces(ctx.fen, ctx.color, min, null, null, ctxBoard(ctx, 'before'))
      .map((h) => `${h.square}:${h.type}`)
  );
  return now.map((h) => ({
    ...h,
    fresh: h.square === ctx.move.to || !before.has(`${h.square}:${h.type}`),
  }));
}

// After the played move: opponent pieces currently en prise to the mover.
export function oppHanging(ctx, min = 2) {
  return hanging(ctx.afterFen, ctx.opp, null, min, ctxBoard(ctx, 'after'));
}

// First capture by the mover in the engine PV that wins real material.
// This is what lets a quiet move claim "wins a pawn": Stockfish's own
// continuation has to show the capture against best defence.
export function pvMaterial(ctx, limit = 6) {
  const pv = ctx.afterPv;
  for (let i = 1; i < Math.min(pv.length, limit); i += 2) {
    const m = pv[i];
    if (m.color !== ctx.color) continue;
    if (m.promotion) {
      return { ply: i, san: m.san, promotion: m.promotion, captured: m.captured || null, gain: 8 };
    }
    if (m.captured) {
      const gain = evaluateExchange(m.before, capturedSquareOf(m)).evaluation;
      if (gain >= 2) {
        return { ply: i, san: m.san, captured: m.captured, square: m.to, gain };
      }
    }
  }
  if (ctx.move.captured) {
    const cg = captureGain(ctx);
    if (cg && cg.gain >= 2) {
      return { ply: 0, san: ctx.move.san, captured: cg.type, square: cg.square, gain: cg.gain };
    }
  }
  return null;
}

/* --------------------------------------------------------------- forks --- */

// Everything the piece on `square` attacks. Uses chess.js attack maps so
// pawn direction and sliding blockers are exact.
export function attacksFrom(fen, square, color, sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  const piece = chess.get(square);
  if (!piece || piece.color !== color) return [];
  const enemy = opposite(color);
  const out = [];
  for (const sq of SQUARES) {
    const target = chess.get(sq);
    if (!target || target.color !== enemy) continue;
    if (!chess.attackers(sq, color).includes(square)) continue;
    out.push({
      square: sq,
      type: target.type,
      value: VALUE[target.type],
      defended: chess.attackers(sq, enemy).length > 0,
    });
  }
  return out;
}

// Fork = the piece on `square` attacks two meaningful targets, cannot be
// won by simply capturing it, and at least one target is actually loose
// enough to win by SEE. A defended knight "forking" two defended knights
// is therefore not reported.
export function forkAt(fen, square, color, pv = [], sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  const piece = chess.get(square);
  if (!piece || piece.color !== color) return null;
  const targets = attacksFrom(fen, square, color, chess).filter(
    (t) => t.type === 'k' || t.value >= 3
  );
  if (targets.length < 2) return null;
  const king = targets.find((t) => t.type === 'k');
  const others = targets.filter((t) => t.type !== 'k');
  if (!others.length) return null;
  if (!king && others.length < 2) return null;
  // If the forker can simply be captured at a profit, the fork doesn't win.
  const enemyGain = evaluateExchange(fen, square, null, chess).evaluation;
  if (enemyGain > 0) return null;
  // The forked targets must be worth winning: SEE on at least one target
  // has to be positive for the forking side.
  const scored = others.map((t) => ({
    ...t,
    gain: evaluateExchange(fen, t.square, null, chess).evaluation,
  }));
  scored.sort((a, b) => b.gain - a.gain || b.value - a.value);
  const best = scored[0];
  if (best.gain < 1) return null;
  const pvConfirmed = pv.some(
    (m) => m.color === color && m.captured &&
      targets.some((t) => t.square === m.to && t.type === m.captured)
  );
  return {
    square,
    piece: piece.type,
    targets,
    king: !!king,
    bestTarget: best,
    bestGain: best.gain,
    pvConfirmed,
  };
}

export function detectFork(ctx) {
  return forkAt(ctx.afterFen, ctx.move.to, ctx.color, ctx.afterPv || [], ctxBoard(ctx, 'after'));
}

// Opponent's best reply in the PV creates a fork against the mover.
export function detectOppFork(ctx) {
  const reply = ctx.afterPv && ctx.afterPv[0];
  if (!reply || reply.color !== ctx.opp) return null;
  const fork = forkAt(reply.after, reply.to, ctx.opp, (ctx.afterPv || []).slice(1));
  if (!fork || fork.piece === 'k') return null;
  return { ...fork, reply: reply.san };
}

/* ------------------------------------------------------ pins / skewers --- */

// Pieces of `color` pinned by an enemy slider. `absolute` pins are to the
// king; relative pins are to a more valuable piece on the same ray.
export function pinsAgainst(fen, color, sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  const enemy = opposite(color);
  const out = [];
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (!p || p.color !== enemy || !SLIDER_DIRS[p.type]) continue;
    for (const [df, dr] of SLIDER_DIRS[p.type]) {
      let f = fileOf(sq) + df;
      let r = rankOf(sq) + dr;
      let first = null;
      while (onBoard(f, r)) {
        const curSq = squareOf(f, r);
        const cur = chess.get(curSq);
        if (cur) {
          if (!first) {
            if (cur.color !== color) break;
            first = { square: curSq, type: cur.type };
          } else {
            if (cur.color !== color) break;
            if (cur.type === 'k' || VALUE[cur.type] > VALUE[first.type]) {
              out.push({
                square: first.square,
                type: first.type,
                pinner: { square: sq, type: p.type },
                behind: { square: curSq, type: cur.type },
                absolute: cur.type === 'k',
              });
            }
            break;
          }
        }
        f += df;
        r += dr;
      }
    }
  }
  return out;
}

// Sliders of `color` skewering an enemy piece (front, more valuable) to
// another enemy piece (back, less valuable) on the same ray. A king in
// front counts as the check component.
export function skewersBy(fen, color, sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  const enemy = opposite(color);
  const out = [];
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (!p || p.color !== color || !SLIDER_DIRS[p.type]) continue;
    for (const [df, dr] of SLIDER_DIRS[p.type]) {
      let f = fileOf(sq) + df;
      let r = rankOf(sq) + dr;
      let first = null;
      while (onBoard(f, r)) {
        const curSq = squareOf(f, r);
        const cur = chess.get(curSq);
        if (cur) {
          if (cur.color !== enemy) break;
          if (!first) {
            first = { square: curSq, type: cur.type };
          } else {
            if (first.type === 'k' || VALUE[first.type] >= 3) {
              if (VALUE[first.type] > VALUE[cur.type]) {
                out.push({
                  slider: { square: sq, type: p.type },
                  front: first,
                  back: { square: curSq, type: cur.type },
                  check: first.type === 'k',
                });
              }
            }
            break;
          }
        }
        f += df;
        r += dr;
      }
    }
  }
  return out;
}

export function detectPin(ctx) {
  const beforeBoard = ctxBoard(ctx, 'before');
  const after = ctxBoard(ctx, 'after');
  const before = new Set(
    pinsAgainst(ctx.fen, ctx.opp, beforeBoard).map((p) => `${p.square}:${p.pinner.square}`)
  );
  const pv = ctx.afterPv || [];
  const now = pinsAgainst(ctx.afterFen, ctx.opp, after)
    .filter((p) => !before.has(`${p.square}:${p.pinner.square}`))
    .map((p) => {
      const pvCapture = pv.some(
        (m) => m.color === ctx.color && m.captured && m.to === p.square
      );
      const extraAttacker = after.attackers(p.square, ctx.color).length > 1;
      const heavyBehind = p.behind.type === 'k' || VALUE[p.behind.type] >= 5;
      return { ...p, pvCapture, extraAttacker, relevant: pvCapture || extraAttacker || heavyBehind };
    })
    .filter((p) => p.relevant);
  return now.length ? now : null;
}

export function detectSkewer(ctx) {
  const before = new Set(
    skewersBy(ctx.fen, ctx.color, ctxBoard(ctx, 'before'))
      .map((s) => `${s.slider.square}:${s.front.square}:${s.back.square}`)
  );
  const pv = ctx.afterPv || [];
  const now = skewersBy(ctx.afterFen, ctx.color, ctxBoard(ctx, 'after'))
    .filter((s) => !before.has(`${s.slider.square}:${s.front.square}:${s.back.square}`))
    .map((s) => {
      const pvCapture = pv.some(
        (m) => m.color === ctx.color && m.captured &&
          m.to === s.back.square && m.captured === s.back.type
      );
      return {
        ...s,
        pvCapture,
        relevant: s.front.type === 'k' || VALUE[s.front.type] >= 5 || pvCapture,
      };
    })
    .filter((s) => s.relevant);
  return now.length ? now : null;
}

/* ------------------------------------------ discovered / double check --- */

// Removing the moved piece from the pre-move position uncovers an attack
// that is genuinely open in the post-move position.
export function detectDiscovered(ctx) {
  const board = ctxBoard(ctx, 'before');
  if (!board.get(ctx.move.from)) return null;
  const after = ctxBoard(ctx, 'after');
  const discoveries = [];
  for (const sq of SQUARES) {
    if (sq === ctx.move.from) continue;
    const slider = board.get(sq);
    if (!slider || slider.color !== ctx.color || !SLIDER_DIRS[slider.type]) continue;
    for (const [df, dr] of SLIDER_DIRS[slider.type]) {
      let f = fileOf(sq) + df;
      let r = rankOf(sq) + dr;
      // The moved piece must be the first blocker on the ray before the move,
      // otherwise this line was already open and nothing was discovered.
      let blocker = null;
      while (onBoard(f, r)) {
        const curSq = squareOf(f, r);
        if (board.get(curSq)) { blocker = curSq; break; }
        f += df;
        r += dr;
      }
      if (blocker !== ctx.move.from) continue;
      f += df;
      r += dr;
      while (onBoard(f, r)) {
        const tSq = squareOf(f, r);
        const t = board.get(tSq);
        if (t) {
          if (t.color === ctx.opp && (t.type === 'k' || VALUE[t.type] >= 3)) {
            const afterTarget = after.get(tSq);
            const stillAttacks = afterTarget && after.attackers(tSq, ctx.color).includes(sq);
            if (stillAttacks) {
              discoveries.push({
                slider: { square: sq, type: slider.type },
                target: { square: tSq, type: t.type },
                check: t.type === 'k',
              });
            }
          }
          break;
        }
        f += df;
        r += dr;
      }
    }
  }
  if (!discoveries.length) return null;
  return { check: discoveries.some((d) => d.check), discoveries };
}

export function detectCheck(ctx) {
  return ctxBoard(ctx, 'after').isCheck();
}

// Double check = the moved piece gives check and another piece's
// discovered check opens at the same time. That's the only way legal
// double check can arise.
export function detectDoubleCheck(ctx) {
  const after = ctxBoard(ctx, 'after');
  if (!after.isCheck()) return null;
  const kingSq = findKing(after, ctx.opp);
  if (!kingSq) return null;
  if (!after.attackers(kingSq, ctx.color).includes(ctx.move.to)) return null;
  const discovered = detectDiscovered(ctx);
  if (!discovered || !discovered.check) return null;
  return { checkers: [ctx.move.to, ...discovered.discoveries.filter((d) => d.check).map((d) => d.slider.square)] };
}

/* ------------------------------------------------------------ back rank --- */

// Is `color`'s king stuck on its home rank with no flight squares while
// the enemy still has a rook or queen? A structural fact; the explanation
// layer only cites it when the PV actually invades the rank.
export function backRankVulnerability(fen, color, sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  const kingSq = findKing(chess, color);
  if (!kingSq) return null;
  const home = color === 'w' ? 1 : 8;
  if (rankOf(kingSq) !== home) return null;
  const enemy = opposite(color);
  const kf = fileOf(kingSq);
  let escapes = 0;
  const dir = color === 'w' ? 1 : -1;
  // Test flight squares with the king lifted off its square: a rook checking
  // on the back rank already attacks the square on the far side of the king,
  // even though the king's own body blocks the ray in the static position.
  const lifted = new Chess(fen);
  lifted.remove(kingSq);
  for (const [df, dr] of [[-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]) {
    const f = kf + df;
    const r = home + dr * dir;
    if (!onBoard(f, r)) continue;
    const sq = squareOf(f, r);
    const p = chess.get(sq);
    if (p) continue;
    if (!lifted.isAttacked(sq, enemy)) escapes++;
  }
  const heavy = [];
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (p && p.color === enemy && (p.type === 'r' || p.type === 'q')) {
      heavy.push({ square: sq, type: p.type });
    }
  }
  return {
    king: kingSq,
    home,
    escapes,
    heavy,
    vulnerable: escapes === 0 && heavy.length > 0,
  };
}

// The played move invades / exploits the opponent's weak back rank, or
// weakens the mover's own back rank and the PV proves the punishment.
export function detectBackRank(ctx) {
  const afterBoard = ctxBoard(ctx, 'after');
  const after = backRankVulnerability(ctx.afterFen, ctx.opp, afterBoard);
  const givesCheck = afterBoard.isCheck();
  const invades = ctx.move.piece === 'r' || ctx.move.piece === 'q';
  const onRank = rankOf(ctx.move.to) === (ctx.opp === 'w' ? 1 : 8);
  const pvMate = ctx.afterPv.some((m) =>
    m.color === ctx.color && (m.piece === 'r' || m.piece === 'q')
  );
  if (ctx.after && mateFor(ctx.after, ctx.color)) {
    return { kind: 'attack', mate: Math.abs(ctx.after.mate), check: givesCheck };
  }
  if (after && after.vulnerable && invades && onRank && givesCheck) {
    return { kind: 'attack', mate: null, check: true };
  }
  if (after && after.vulnerable && pvMate && ctx.after && mateFor(ctx.after, ctx.color)) {
    return { kind: 'attack', mate: Math.abs(ctx.after.mate), check: givesCheck };
  }

  const before = backRankVulnerability(ctx.fen, ctx.color, ctxBoard(ctx, 'before'));
  const own = backRankVulnerability(ctx.afterFen, ctx.color, afterBoard);
  const reply = ctx.afterPv && ctx.afterPv[0];
  if (own && own.vulnerable && !(before && before.vulnerable) && reply) {
    const afterReply = new Chess(reply.after);
    const replyChecks = afterReply.isCheck();
    const heavy = reply.piece === 'r' || reply.piece === 'q';
    const allowsMate = ctx.after && mateFor(ctx.after, ctx.opp);
    const pvMates = (ctx.afterPv || []).some((m) => new Chess(m.after).isCheckmate());
    if (replyChecks && heavy && (allowsMate || pvMates)) {
      return {
        kind: 'weakens',
        reply: reply.san,
        mate: allowsMate ? Math.abs(ctx.after.mate) : null,
      };
    }
  }
  return null;
}

/* --------------------------------------------------------- trapped etc --- */

export function trappedPieces(fen, color, min = 2, sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  return hanging(fen, color, null, min, chess)
    .filter((h) => isPieceTrapped(fen, h.square, {}, chess))
    .map((h) => ({ square: h.square, type: h.type, value: h.value }));
}

export function detectTrapped(ctx, preOwn = null, preOpp = null) {
  const afterBoard = ctxBoard(ctx, 'after');
  const ownList = preOwn || hanging(ctx.afterFen, ctx.color, ctx.move, 2, afterBoard);
  const oppList = preOpp || hanging(ctx.afterFen, ctx.opp, null, 2, afterBoard);
  const own = ownList
    .filter((h) => isPieceTrapped(ctx.afterFen, h.square, {}, afterBoard))
    .map((h) => ({ square: h.square, type: h.type, value: h.value }));
  const opp = oppList
    .filter((h) => isPieceTrapped(ctx.afterFen, h.square, {}, afterBoard))
    .map((h) => ({ square: h.square, type: h.type, value: h.value }));
  if (!own.length && !opp.length) return null;
  return { own, opp };
}

/* -------------------------------------------------- overloaded defenders --- */

// `defenderSq` is the sole defender of one or more of its own pieces worth
// at least a minor piece.
export function soleDefended(fen, color, defenderSq, sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  const def = chess.get(defenderSq);
  if (!def || def.color !== color) return [];
  const out = [];
  for (const sq of SQUARES) {
    if (sq === defenderSq) continue;
    const p = chess.get(sq);
    // The king is not a "ward" to be defended: attacks on it are checks, not
    // an overload of the piece that happens to cover the king's square.
    if (!p || p.color !== color || p.type === 'k' || VALUE[p.type] < 3) continue;
    const defenders = chess.attackers(sq, color);
    if (defenders.length === 1 && defenders[0] === defenderSq) {
      out.push({ square: sq, type: p.type, value: VALUE[p.type] });
    }
  }
  return out;
}

// Single-pass computation of overloaded defenders: parses the FEN once and
// calls chess.attackers(sq, color) at most once per non-king minor+ piece.
export function overloadedDefenders(fen, color, sharedChess = null) {
  const chess = readBoard(fen, sharedChess);
  const byDefender = new Map();
  for (const sq of SQUARES) {
    const p = chess.get(sq);
    if (!p || p.color !== color || p.type === 'k' || VALUE[p.type] < 3) continue;
    const defenders = chess.attackers(sq, color);
    if (defenders.length !== 1) continue;
    const defSq = defenders[0];
    const def = chess.get(defSq);
    if (!def || def.color !== color || def.type === 'k') continue;
    let wards = byDefender.get(defSq);
    if (!wards) {
      wards = [];
      byDefender.set(defSq, wards);
    }
    wards.push({ square: sq, type: p.type, value: VALUE[p.type] });
  }
  const out = [];
  // Preserve the original square order: explanation selection can use
  // the first matching defender when several are overloaded.
  for (const defSq of SQUARES) {
    const wards = byDefender.get(defSq);
    if (wards?.length >= 2) {
      out.push({ defender: { square: defSq, type: chess.get(defSq).type }, wards });
    }
  }
  return out;
}

export function detectOverloaded(ctx) {
  const before = ctxBoard(ctx, 'before');
  const after = ctxBoard(ctx, 'after');
  const reply = ctx.afterPv && ctx.afterPv[0];
  const opp = overloadedDefenders(ctx.afterFen, ctx.opp, after)
    .map((o) => {
      const attacked = o.wards.filter((w) => after.attackers(w.square, ctx.color).length > 0);
      const attackedBefore = o.wards.filter((w) => before.attackers(w.square, ctx.color).length > 0).length;
      return { ...o, attacked, attackedBefore, newlyExploited: attacked.length > attackedBefore };
    })
    .filter((o) => (o.attacked.length >= 2 && o.newlyExploited) ||
      (reply && reply.captured && o.wards.some((w) => reply.to === w.square && reply.captured === w.type && o.newlyExploited)));
  const beforeMine = new Set(
    overloadedDefenders(ctx.fen, ctx.color, before).map((o) => o.defender.square)
  );
  const mine = overloadedDefenders(ctx.afterFen, ctx.color, after)
    .filter((o) => !beforeMine.has(o.defender.square))
    .map((o) => {
      const hits = reply && reply.captured
        ? o.wards.filter((w) => w.square === reply.to && w.type === reply.captured)
        : [];
      return { ...o, hits, reply: reply?.san || null };
    })
    .filter((o) => o.hits.length > 0);
  if (!opp.length && !mine.length) return null;
  return { opp, mine };
}

/* --------------------------------------- removal / deflection / decoy --- */

// Our move captured a piece that was the only defender of another enemy
// piece, which is now undefended and attacked / loose.
export function detectRemovalOfDefender(ctx) {
  if (!ctx.move.captured) return null;
  const capturedSq = capturedSquareOf(ctx.move);
  const wards = soleDefended(ctx.fen, ctx.opp, capturedSq, ctxBoard(ctx, 'before'));
  if (!wards.length) return null;
  const after = ctxBoard(ctx, 'after');
  const hits = wards.filter((w) => {
    const piece = after.get(w.square);
    if (!piece || piece.color !== ctx.opp || piece.type !== w.type) return false;
    if (after.attackers(w.square, ctx.opp).length) return false;
    const attacked = after.attackers(w.square, ctx.color).length > 0;
    return attacked || evaluateExchange(ctx.afterFen, w.square, null, after).evaluation >= 2;
  });
  if (!hits.length) return null;
  const pvCapture = (ctx.afterPv || []).find(
    (m, i) => i % 2 === 1 && m.color === ctx.color && m.captured &&
      hits.some((h) => h.square === m.to && h.type === m.captured)
  );
  return {
    captured: { square: capturedSq, type: ctx.move.captured, san: ctx.move.san },
    wards: hits,
    pvConfirmed: !!pvCapture,
  };
}

// PV-validated deflection: the opponent's best reply moves the sole
// defender away and the following PV move takes what it was defending.
export function detectDeflection(ctx) {
  const pv = ctx.afterPv || [];
  if (pv.length < 2) return null;
  const [reply, next] = pv;
  if (reply.color !== ctx.opp || next.color !== ctx.color) return null;
  if (!reply.from || reply.to === reply.from) return null;
  if (reply.captured && reply.to === next.to) return null;
  if (!next.captured) return null;
  const after = ctxBoard(ctx, 'after');
  const wards = soleDefended(ctx.afterFen, ctx.opp, reply.from, after);
  const target = wards.find((w) => w.square === next.to && w.type === next.captured);
  if (!target) return null;
  const check = after.isCheck();
  const attackedDefender = after.attackers(reply.from, ctx.color).includes(ctx.move.to);
  const attackedWard = after.attackers(target.square, ctx.color).length > 0;
  if (!check && !attackedDefender && !attackedWard) return null;
  return {
    defender: { square: reply.from, type: reply.piece },
    ward: target,
    reply: reply.san,
    capture: next.san,
    forcedBy: check ? 'check' : attackedDefender ? 'defender' : 'ward',
  };
}

// PV-validated decoy: the opponent accepts sacrificed material on the
// reply square and the following PV move is check, mate or wins a big piece.
export function detectDecoy(ctx) {
  const pv = ctx.afterPv || [];
  if (pv.length < 2) return null;
  const [reply, next] = pv;
  if (reply.color !== ctx.opp || next.color !== ctx.color) return null;
  const own = hanging(ctx.afterFen, ctx.color, ctx.move, 2, ctxBoard(ctx, 'after'));
  if (!own.length) return null;
  const takenSquare = capturedSquareOf(reply) || reply.to;
  const accepted = !!reply.captured &&
    own.some((h) => h.square === takenSquare && h.type === reply.captured);
  if (!accepted) return null;
  const afterNext = new Chess(next.after);
  const givesCheck = afterNext.isCheck();
  const mates = afterNext.isCheckmate();
  const mateSoon = mates || !!(ctx.after && ctx.after.mate != null && mateFor(ctx.after, ctx.color));
  const bigWin = next.captured && VALUE[next.captured] >= 5;
  if (!(mates || mateSoon || bigWin || (givesCheck && next.captured))) return null;
  return {
    sacrificed: { type: reply.captured || ctx.move.piece, square: reply.to },
    decoyed: { type: reply.piece, square: reply.to },
    reply: reply.san,
    followup: next.san,
    check: givesCheck,
    mates,
    mateSoon,
    wins: bigWin ? next.captured : null,
  };
}

// Zwischenzug (in-between move): a check that interrupts an expected
// recapture. Case A: the played move is the in-between check instead of a
// recapture. Case B: the opponent's PV reply is the in-between check.
export function detectZwischenzug(ctx) {
  const prev = ctx.prevMove;
  if (prev && prev.captured && prev.color === ctx.opp) {
    // The capturing piece sits on prev.to; recapturing means taking it there.
    const recaptureSq = prev.to;
    const before = ctxBoard(ctx, 'before');
    const hadRecapture = before.attackers(recaptureSq, ctx.color).length > 0;
    if (hadRecapture && ctx.move.to !== recaptureSq && ctxBoard(ctx, 'after').isCheck()) {
      return { by: 'mover', check: true, san: ctx.move.san, skipped: recaptureSq };
    }
  }
  const reply = ctx.afterPv && ctx.afterPv[0];
  if (ctx.move.captured && reply && reply.color === ctx.opp) {
    const after = ctxBoard(ctx, 'after');
    const canRecapture = after.attackers(ctx.move.to, ctx.opp).length > 0;
    if (canRecapture && reply.to !== ctx.move.to && new Chess(reply.after).isCheck()) {
      return { by: 'opponent', check: true, san: reply.san, skipped: ctx.move.to };
    }
  }
  return null;
}

/* ---------------------------------------------------- sacrifice / promo --- */

export function detectSacrifice(ctx) {
  const own = ownHanging(ctx);
  const fresh = own.filter((h) => h.fresh);
  if (!fresh.length) return null;
  const primary = [...fresh].sort((a, b) => b.value - a.value || (a.square === ctx.move.to ? -1 : 1))[0];
  const win = moverWin(ctx.after, ctx.color);
  const mate = mateFor(ctx.after, ctx.color);
  const sound = mate || (win != null && win >= 45);
  const cheapest = primary.attackers && primary.attackers[0];
  const exchangeSac = ctx.move.piece === 'r' && primary.type === 'r' &&
    primary.square === ctx.move.to && cheapest && VALUE[cheapest.piece] <= 3;
  const reply = ctx.afterPv && ctx.afterPv[0];
  const accepted = !!(reply && reply.captured &&
    (capturedSquareOf(reply) || reply.to) === primary.square);
  return {
    piece: primary.type,
    square: primary.square,
    value: primary.value,
    pieces: fresh,
    sound,
    win,
    mate: mate && ctx.after.mate != null ? Math.abs(ctx.after.mate) : null,
    exchangeSac,
    accepted,
    replySan: accepted ? reply.san : null,
  };
}

export function detectPromotion(ctx) {
  const m = ctx.move;
  const after = ctxBoard(ctx, 'after');
  if (m.promotion) {
    return {
      kind: 'promotion',
      promoted: m.promotion,
      to: m.to,
      captured: m.captured || null,
      check: after.isCheck(),
    };
  }
  const promoRank = ctx.color === 'w' ? 7 : 2;
  if (m.piece !== 'p' || rankOf(m.to) !== promoRank) return null;
  const nextRank = ctx.color === 'w' ? 8 : 1;
  const promoSquare = m.to[0] + nextRank;
  if (after.get(promoSquare)) return null;
  const pawnHanging = hanging(ctx.afterFen, ctx.color, m, 1, after).some((h) => h.square === m.to);
  const pvPromo = (ctx.afterPv || []).some((x) => x.color === ctx.color && x.promotion);
  const win = moverWin(ctx.after, ctx.color);
  if (pvPromo || (!pawnHanging && win != null && win >= 55)) {
    return { kind: 'promotion-threat', to: m.to, promoSquare, pvPromo };
  }
  return null;
}

export function isPassedPawn(chess, sq, color) {
  const p = chess.get(sq);
  if (!p || p.type !== 'p' || p.color !== color) return false;
  const f = fileOf(sq);
  const r = rankOf(sq);
  for (const s of SQUARES) {
    const q = chess.get(s);
    if (!q || q.color === color || q.type !== 'p') continue;
    if (Math.abs(fileOf(s) - f) <= 1 && (color === 'w' ? rankOf(s) > r : rankOf(s) < r)) return false;
  }
  return true;
}

export function detectPassedPawn(ctx) {
  if (ctx.move.piece !== 'p') return null;
  const after = ctxBoard(ctx, 'after');
  const sq = ctx.move.to;
  if (!isPassedPawn(after, sq, ctx.color)) return null;
  const rank = rankOf(sq);
  const advance = ctx.color === 'w' ? rank - 2 : 7 - rank;
  const pvPush = (ctx.afterPv || []).some((x) => x.color === ctx.color && x.piece === 'p' && x.from === sq);
  if (advance >= 4 || pvPush) {
    return { square: sq, rank, onSeventh: rank === (ctx.color === 'w' ? 7 : 2), pvPush };
  }
  return null;
}

/* ------------------------------------------------------------- mating --- */

export function detectMate(ctx) {
  const { before, after, color } = ctx;
  if (after && after.mate != null) {
    if (mateFor(after, color)) {
      return {
        kind: 'mate',
        in: Math.abs(after.mate),
        checkmateNow: ctxBoard(ctx, 'after').isCheckmate(),
      };
    }
    if (mateFor(after, ctx.opp)) {
      return { kind: 'allows-mate', in: Math.abs(after.mate), replySan: ctx.afterPv?.[0]?.san || null };
    }
  }
  if (before && before.mate != null && mateFor(before, color)) {
    const bestMove = before.best ? moveFromUci(ctx.fen, before.best) : null;
    return {
      kind: 'missed-mate',
      in: Math.abs(before.mate),
      bestSan: before.bestSan || bestMove?.san || null,
    };
  }
  return null;
}

export function detectStalemate(ctx) {
  return ctxBoard(ctx, 'after').isStalemate() ? { kind: 'stalemate' } : null;
}

// Draw by perpetual check: drawish evaluation, engine PV showing at least
// two checks by the side claimed to be giving them, and the right eval
// direction (mover was worse, or opponent was winning before the blunder).
export function detectPerpetual(ctx) {
  const { before, after, color, opp } = ctx;
  if (!after || after.mate != null || !before) return null;
  if (!Number.isFinite(after.win) || Math.abs(after.win - 50) > 3) return null;
  const beforeMover = moverWin(before, color);
  const wasWorse = before.mate != null
    ? !mateFor(before, color)
    : beforeMover != null && beforeMover <= 40;
  const wasWinning = before.mate != null
    ? mateFor(before, color)
    : beforeMover != null && beforeMover >= 60;
  const checksBy = (side) => (ctx.afterPv || []).filter(
    (m, i) => m.color === side && new Chess(m.after).isCheck()
  );
  const mine = checksBy(color);
  if (wasWorse && mine.length >= 2) return { by: 'mover', checks: mine.length };
  const theirs = checksBy(opp);
  if (wasWinning && theirs.length >= 2) return { by: 'opponent', checks: theirs.length };
  return null;
}

/* ------------------------------------------------- best-reply summary --- */

// What does the engine's best reply after the played move actually win?
// Used to explain bad moves from concrete consequences, not adjectives.
export function replyInfo(ctx) {
  const reply = ctx.afterPv && ctx.afterPv[0];
  if (!reply) return null;
  const info = { san: reply.san, move: reply, check: new Chess(reply.after).isCheck() };
  if (reply.captured) {
    const square = capturedSquareOf(reply);
    const gain = evaluateExchange(ctx.afterFen, square).evaluation;
    info.capture = { type: reply.captured, square, gain };
  }
  if (new Chess(reply.after).isCheckmate()) info.mate = true;
  return info;
}
