// Intelligent move explanations.
//
// Pipeline (each stage independently testable):
//   positions  → tactics.js       geometry / SEE / legal continuations
//   structure  → positional.js    concrete positional deltas caused by a move
//   evidence   → engine PVs       Stockfish continuations from the stored evals
//   priority   → this file        pick the reason that best explains the grade
//   language   → this file        deterministic, context-specific sentences
//
// Everything is local and deterministic: no random choices, no external
// services, no new engine searches. Explanations are derived from the move,
// the actual board before/after it, and the already-cached evaluation packs
// (win%, mate, best move, 2-line MultiPV, PV). When no concrete tactical or
// positional cause can be validated, the explanation says so using only the
// evaluation change.

import { Chess } from './lib/chess.js';
import { CLASSES } from './classify.js';
import * as T from './tactics.js';
import * as P from './positional.js';

const {
  NAME, VALUE, sideName, moverWin, mateFor, rankOf, fileOf,
  buildContext, moveFromUci, detectFork, detectOppFork, detectPin, detectSkewer,
  detectDiscovered, detectDoubleCheck, detectCheck, detectBackRank, detectTrapped,
  detectOverloaded, detectRemovalOfDefender, detectDeflection, detectDecoy,
  detectZwischenzug, detectSacrifice, detectPromotion, detectPassedPawn,
  detectMate, detectPerpetual, detectStalemate, replyInfo, ownHanging, oppHanging,
  captureGain, pvMaterial,
} = T;

/* ------------------------------------------------------------ phrases --- */

function sqName(square) {
  return square || '';
}

function pieceWithSquare(type, square) {
  return `${NAME[type] || type} on ${sqName(square)}`;
}

function lowerFirst(s) {
  return s ? s[0].toLowerCase() + s.slice(1) : s;
}

function joinPhrases(items) {
  const list = items.filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}

function shortEval(ev) {
  if (!ev) return '';
  if (ev.mate != null) return ev.text || `${ev.mate > 0 ? '+M' : '-M'}${Math.abs(ev.mate)}`;
  return ev.text || '';
}

// Trailing clause for sentences that already describe what the move does.
// Returns "" when there is no evaluation to anchor it to.
function advantageTail(after, color) {
  if (!after) return '';
  const side = sideName(color);
  if (after.mate != null) {
    if (mateFor(after, color)) return `, forcing mate in ${Math.abs(after.mate)}`;
    return '';
  }
  const win = moverWin(after, color);
  if (win == null) return '';
  const text = after.text ? ` (${after.text})` : '';
  if (win >= 85) return `, keeping ${side} in a winning position${text}`;
  if (win >= 60) return `, keeping ${side}'s advantage${text}`;
  if (win >= 45) return `, keeping the position balanced${text}`;
  return `, leaving ${side} under pressure${text}`;
}

function keepTail(win, side) {
  if (win == null) return 'an unclear position';
  if (win >= 85) return `${side} in a winning position`;
  if (win >= 60) return `${side} on top`;
  if (win >= 45) return 'the position balanced';
  return `${side} fighting for a draw`;
}

/* -------------------------------------------------------------- analysis --- */

function analyzeAll(ctx) {
  const own = ownHanging(ctx);
  const opp = oppHanging(ctx);
  const tactical = {
    own,
    opp,
    capture: captureGain(ctx),
    fork: detectFork(ctx),
    oppFork: detectOppFork(ctx),
    pin: detectPin(ctx),
    skewer: detectSkewer(ctx),
    discovered: detectDiscovered(ctx),
    doubleCheck: detectDoubleCheck(ctx),
    check: detectCheck(ctx),
    backRank: detectBackRank(ctx),
    trapped: detectTrapped(ctx, own, opp),
    overloaded: detectOverloaded(ctx),
    removal: detectRemovalOfDefender(ctx),
    deflection: detectDeflection(ctx),
    decoy: detectDecoy(ctx),
    zwischenzug: detectZwischenzug(ctx),
    sacrifice: detectSacrifice(ctx),
    promotion: detectPromotion(ctx),
    passed: detectPassedPawn(ctx),
    mate: detectMate(ctx),
    stalemate: detectStalemate(ctx),
    perpetual: detectPerpetual(ctx),
    reply: replyInfo(ctx),
    pvMaterial: pvMaterial(ctx),
  };
  const positional = P.positionalFacts(ctx, tactical.capture);
  return { tactical, positional };
}

/* ---------------------------------------------------- positive clauses --- */

// Returns [{ tag, text, rank, key }] — verb phrases describing what the
// move accomplishes, sorted by evidence strength.
function positiveClauses(ctx, A) {
  const out = [];
  const t = A.tactical;
  const p = A.positional;
  const side = sideName(ctx.color);
  const opp = sideName(ctx.opp);
  const add = (rank, tag, text, key = tag) => {
    if (text) out.push({ rank, tag, text, key });
  };

  if (t.mate?.kind === 'mate') {
    if (t.mate.checkmateNow || t.mate.in === 1) {
      add(100, 'Checkmate', `delivers checkmate`, 'mate');
    } else {
      add(100, 'Forced mate', `forces mate in ${t.mate.in}`, 'mate');
    }
  }

  if (t.stalemate && ctx.before && moverWin(ctx.before, ctx.color) != null &&
      moverWin(ctx.before, ctx.color) <= 45) {
    add(98, 'Stalemate', `stalemates the opponent to secure a draw`, 'stalemate');
  }

  if (t.backRank?.kind === 'attack' && t.mate?.kind !== 'mate') {
    add(86, 'Back rank', `invades the weak back rank${t.check ? ' with check' : ''}`, 'back-rank');
  }

  if (t.promotion?.kind === 'promotion') {
    const promo = t.promotion;
    const cap = promo.captured ? `, capturing the ${NAME[promo.captured]}` : '';
    add(92, 'Promotion', `promotes to a ${NAME[promo.promoted]}${cap}${promo.check ? ' with check' : ''}`, 'promotion');
  } else if (t.promotion?.kind === 'promotion-threat') {
    add(74, 'Promotion threat', `creates a promotion threat with the pawn on ${t.promotion.to}`, 'promotion-threat');
  }

  if (t.sacrifice?.sound) {
    const s = t.sacrifice;
    const text = s.exchangeSac
      ? `gives up the exchange with the rook on ${s.square}`
      : `sacrifices the ${NAME[s.piece]} on ${s.square}`;
    add(s.mate != null ? 89 : s.exchangeSac ? 80 : 78,
      s.exchangeSac ? 'Exchange sac' : 'Sacrifice', text, 'sacrifice');
  }
  // Activity/development claims about a piece that is deliberately given up
  // would contradict the sacrifice; keep supporting facts to the rest.
  const sacked = !!(t.sacrifice?.sound);

  if (t.capture && t.capture.gain >= 1 && !t.removal) {
    const c = t.capture;
    const value = VALUE[c.type];
    let text;
    if (c.type === 'p') text = `wins a pawn${c.square ? ` on ${c.square}` : ''}`;
    else if (c.gain >= value) text = `wins the ${NAME[c.type]} on ${c.square}`;
    else if (c.type === 'r' && c.gain === 2) text = `wins the exchange with ${ctx.move.san}`;
    else text = 'wins material';
    add(72, c.type === 'p' ? 'Wins a pawn' : 'Wins material', text, 'capture');
  }

  if (t.fork && t.fork.king) {
    const other = t.fork.targets.filter((x) => x.type !== 'k')
      .sort((a, b) => b.gain - a.gain || b.value - a.value)[0];
    if (other) {
      add(76, 'Fork',
        `forks the king and the ${pieceWithSquare(other.type, other.square)}`, 'fork');
    }
  } else if (t.fork) {
    const sorted = [...t.fork.targets].sort((a, b) => b.value - a.value);
    if (sorted.length >= 2) {
      add(76, 'Fork',
        `forks the ${pieceWithSquare(sorted[0].type, sorted[0].square)} and the ${pieceWithSquare(sorted[1].type, sorted[1].square)}`,
        'fork');
    }
  }

  if (t.doubleCheck) {
    add(84, 'Double check', 'delivers double check', 'double-check');
  } else if (t.discovered) {
    if (t.discovered.check) {
      const d = t.discovered.discoveries.find((x) => x.check);
      add(75, 'Discovered check',
        `uncovers a discovered check from the ${NAME[d.slider.type]} on ${d.slider.square}`, 'discovered');
    } else {
      const d = t.discovered.discoveries[0];
      add(71, 'Discovered attack',
        `uncovers a discovered attack on the ${pieceWithSquare(d.target.type, d.target.square)}`, 'discovered');
    }
  }

  if (t.pin && t.pin.length) {
    const best = [...t.pin].sort((a, b) => (b.absolute ? 1 : 0) - (a.absolute ? 1 : 0) ||
      VALUE[b.behind.type] - VALUE[a.behind.type])[0];
    const behind = best.behind.type === 'k' ? 'king' : NAME[best.behind.type];
    add(69, 'Pin',
      `pins the ${pieceWithSquare(best.type, best.square)} to the ${behind}${best.absolute ? '' : ` on ${best.behind.square}`}`,
      'pin');
  }

  if (t.skewer && t.skewer.length) {
    const s = [...t.skewer].sort((a, b) => VALUE[b.back.type] - VALUE[a.back.type])[0];
    const front = s.front.type === 'k' ? `king on ${s.front.square}` : pieceWithSquare(s.front.type, s.front.square);
    add(70, 'Skewer',
      `skewers the ${front} and the ${pieceWithSquare(s.back.type, s.back.square)}`, 'skewer');
  }

  if (t.removal) {
    const w = t.removal.wards[0];
    add(68, 'Removes defender',
      `captures the ${NAME[t.removal.captured.type]} on ${t.removal.captured.square}, the defender of the ${pieceWithSquare(w.type, w.square)}`,
      'removal');
  }

  if (t.overloaded?.opp?.length) {
    const o = t.overloaded.opp[0];
    const w = o.wards.slice(0, 2);
    add(67, 'Overloaded defender',
      `overloads the ${pieceWithSquare(o.defender.type, o.defender.square)}, which is trying to defend the ${pieceWithSquare(w[0].type, w[0].square)} and the ${pieceWithSquare(w[1].type, w[1].square)}`,
      'overloaded');
  }

  if (t.deflection) {
    const d = t.deflection;
    add(69, 'Deflection',
      `deflects the ${pieceWithSquare(d.defender.type, d.defender.square)} from defending the ${pieceWithSquare(d.ward.type, d.ward.square)}${d.forcedBy === 'check' ? ' with check' : ''}`,
      'deflection');
  }

  if (t.decoy) {
    const d = t.decoy;
    const outcome = d.mates ? 'delivers mate'
      : d.mateSoon ? 'starts a forced mate'
        : d.check ? 'gives check'
          : d.wins ? `wins the ${NAME[d.wins]}`
            : 'wins material';
    add(69, 'Decoy',
      `decoys the ${NAME[d.decoyed.type]} to ${d.decoyed.square} by sacrificing the ${NAME[d.sacrificed.type]}, so that ${d.followup} ${outcome}`,
      'decoy');
  }

  if (t.zwischenzug?.by === 'mover') {
    add(66, 'Zwischenzug', `plays the in-between check ${t.zwischenzug.san}`, 'zwischenzug');
  }

  if (t.trapped?.opp?.length) {
    const h = [...t.trapped.opp].sort((a, b) => b.value - a.value)[0];
    add(63, 'Trapped piece', `traps the ${pieceWithSquare(h.type, h.square)}`, 'trapped');
  }

  if (t.passed) {
    const pa = t.passed;
    if (pa.onSeventh) add(64, 'Passed pawn', `pushes the passed pawn on ${pa.square} to the seventh rank`, 'passed');
    else add(58, 'Passed pawn', `advances the passed pawn to ${pa.square}`, 'passed');
  }

  if (t.perpetual?.by === 'mover') {
    add(70, 'Perpetual check', `forces a draw by perpetual check`, 'perpetual');
  }

  if (t.pvMaterial && !(t.capture && t.capture.gain >= 1 && t.pvMaterial.ply === 0)) {
    const m = t.pvMaterial;
    if (m.promotion) {
      add(60, 'Wins material', `wins material by promoting with ${m.san}`, 'pv-win');
    } else if (m.captured === 'p') {
      add(57, 'Wins a pawn', `wins a pawn with ${m.san} on ${m.square}`, 'pv-win');
    } else {
      add(61, 'Wins material', `wins the ${pieceWithSquare(m.captured, m.square)} with ${m.san}`, 'pv-win');
    }
  }

  // Positional support (never outranks a concrete tactic).
  if (p.castling) {
    add(46, 'Castling', `castles ${p.castling.side} to bring the king to safety`, 'castling');
  }
  if (p.development && !sacked) {
    const d = p.development;
    add(38, 'Development',
      d.gainedCenter
        ? `develops the ${NAME[d.piece]} toward the centre`
        : `develops the ${NAME[d.piece]} to ${d.to}`, 'development');
  }
  if (p.center && !sacked) {
    const squares = (p.center.added || [p.center.square]).filter(Boolean);
    let wording;
    if (p.center.pawn) wording = `claims space in the centre with the pawn on ${p.center.square}`;
    else if (squares.length && squares[0] === p.center.square) wording = `occupies the central square ${p.center.square}`;
    else if (squares.length >= 2) wording = `controls the central squares ${joinPhrases(squares)} from ${p.center.square}`;
    else wording = `increases central control from ${p.center.square}`;
    add(42, 'Center control', wording, 'center');
  }
  if (p.openFile && !(sacked && p.openFile.piece === ctx.move.piece && p.openFile.piece !== 'pawn')) {
    const o = p.openFile;
    if (o.piece === 'pawn') {
      add(41, 'Open file', `opens the ${o.file}-file`, 'open-file');
    } else {
      add(40, 'Open file',
        `activates the ${NAME[o.piece]} on the ${o.full ? 'open' : 'semi-open'} ${o.file}-file`, 'open-file');
    }
  }
  if (p.rook && !(sacked && ctx.move.piece === 'r')) {
    const r = p.rook;
    if (r.reason === 'seventh') add(48, 'Rook activity', `invades the seventh rank with the rook`, 'rook');
    else if (r.reason === 'check') add(47, 'Rook activity', `activates the rook with check`, 'rook');
    else if (r.reason === 'open-file') add(44, 'Rook activity', `activates the rook on the ${r.file}-file`, 'rook');
  }
  if (p.outpost && !sacked) {
    add(45, 'Outpost', `plants the ${NAME[p.outpost.piece]} on a protected outpost at ${p.outpost.square}`, 'outpost');
  }
  if (p.bishopPair?.gained === true) {
    add(43, 'Bishop pair', `keeps the bishop pair`, 'bishop-pair');
  }
  if (p.exchange?.favorable && !(t.capture && t.capture.gain >= 1)) {
    add(44, 'Favourable exchange',
      `simplifies the position by trading while ahead`, 'exchange');
  }
  if (p.kingActivity) {
    add(44, 'Endgame king', `activates the king in the endgame`, 'king-activity');
  }
  if (p.mobility?.kind === 'mobility' && !sacked) {
    add(32, 'Mobility', `improves piece activity with ${p.mobility.delta} more legal moves`, 'mobility');
  }
  if (p.pawns?.isolatedRelieved?.length) {
    add(36, 'Pawn structure', `repairs the pawn structure`, 'pawn-structure');
  }

  for (const c of out) c.text = lowerFirst(c.text);
  out.sort((a, b) => b.rank - a.rank);
  return out;
}

/* ---------------------------------------------------- negative clauses --- */

function negativeClauses(ctx, A, { bestSan = null } = {}) {
  const out = [];
  const t = A.tactical;
  const p = A.positional;
  const opp = sideName(ctx.opp);
  const add = (rank, tag, text, key = tag) => {
    if (text) out.push({ rank, tag, text: lowerFirst(text), key });
  };

  const hangingByReply = t.reply?.capture && t.reply.capture.gain >= 1
    ? t.own.find((h) => h.square === t.reply.capture.square && h.type === t.reply.capture.type)
    : null;

  if (t.stalemate && ctx.before && moverWin(ctx.before, ctx.color) != null &&
      moverWin(ctx.before, ctx.color) >= 55) {
    add(99, 'Stalemate', `stalemates the opponent and turns a winning position into a draw`, 'stalemate');
  }

  if (t.mate?.kind === 'allows-mate') {
    if (t.backRank?.kind === 'weakens') {
      add(100, 'Back rank',
        `weakens the back rank and allows a forced mate in ${t.mate.in}${t.mate.replySan ? ` (${t.mate.replySan} starts it)` : ''}`,
        'back-rank-mate');
      add(99, 'Allows mate', `allows a forced mate in ${t.mate.in}`, 'allows-mate');
    } else {
      add(100, 'Allows mate',
        `allows a forced mate in ${t.mate.in}${t.mate.replySan ? `, starting with ${t.mate.replySan}` : ''}`,
        'allows-mate');
    }
  } else if (t.mate?.kind === 'missed-mate') {
    add(97, 'Missed mate',
      `misses a forced mate in ${t.mate.in}${bestSan ? ` — ${bestSan} would have forced it` : ''}`, 'missed-mate');
  }

  if (t.backRank?.kind === 'weakens' && t.mate?.kind !== 'allows-mate') {
    add(82, 'Back rank',
      `weakens the back rank — ${t.backRank.reply} invades with check`, 'back-rank');
  }

  if (hangingByReply) {
    const h = hangingByReply;
    const defended = T.ctxBoard(ctx, 'after').attackers(h.square, ctx.color).length > 0;
    const lead = h.fresh ? 'leaves' : 'does not address';
    add(93, 'Hanging piece',
      `${lead} the ${pieceWithSquare(h.type, h.square)} ${defended ? 'insufficiently defended' : 'undefended'} and ${opp} wins it with ${t.reply.san}`,
      'hanging');
  } else if (t.sacrifice && !t.sacrifice.sound) {
    const s = t.sacrifice;
    const how = t.reply?.capture
      ? ` and ${opp} takes it with ${t.reply.san}`
      : '';
    add(92, 'Loses material',
      `gives away the ${pieceWithSquare(s.piece, s.square)}${how}`, 'unsound-sacrifice');
  } else if (t.own.length && t.own.some((h) => h.fresh)) {
    const h = [...t.own].filter((x) => x.fresh).sort((a, b) => b.value - a.value)[0];
    add(86, 'Hanging piece', `leaves the ${pieceWithSquare(h.type, h.square)} hanging`, 'hanging');
  }

  if (t.oppFork) {
    const f = t.oppFork;
    const targets = f.targets.filter((x) => x.type !== 'k').sort((a, b) => b.value - a.value);
    let text;
    if (f.king) {
      text = `allows ${f.reply} to fork the king and the ${pieceWithSquare(targets[0].type, targets[0].square)}`;
    } else {
      text = `allows ${f.reply} to fork the ${pieceWithSquare(targets[0].type, targets[0].square)} and the ${pieceWithSquare((targets[1] || targets[0]).type, (targets[1] || targets[0]).square)}`;
    }
    add(88, 'Allows fork', text, 'allows-fork');
  }

  if (t.reply?.capture && !hangingByReply && !t.oppFork && t.reply.capture.gain >= 1) {
    const c = t.reply.capture;
    add(84, c.type === 'p' ? 'Loses a pawn' : 'Loses material',
      `allows ${t.reply.san} to win the ${pieceWithSquare(c.type, c.square)}`, 'loses-material');
  }

  if (t.perpetual?.by === 'opponent') {
    add(80, 'Perpetual check', `allows a draw by perpetual check`, 'perpetual');
  }

  if (t.overloaded?.mine?.length) {
    const o = t.overloaded.mine[0];
    const w = o.wards.slice(0, 2);
    add(77, 'Overloaded defender',
      `leaves the ${pieceWithSquare(o.defender.type, o.defender.square)} overloaded — it cannot defend both the ${pieceWithSquare(w[0].type, w[0].square)} and the ${pieceWithSquare(w[1].type, w[1].square)}${o.reply ? `, and ${o.reply} exploits that` : ''}`,
      'overloaded');
  }

  if (t.zwischenzug?.by === 'opponent') {
    add(72, 'Zwischenzug', `allows the in-between check ${t.zwischenzug.san} instead of a recapture`, 'zwischenzug');
  }

  // Positional concessions.
  if (p.castlingLoss) {
    add(46, 'Castling', `gives up the right to castle ${p.castlingLoss.lost[0]}`, 'castling-loss');
  }
  if (p.bishopPair?.gained === false) {
    add(45, 'Bishop pair', `gives up the bishop pair`, 'bishop-pair-loss');
  }
  if (p.kingSafety?.weakened) {
    add(43, 'King safety', `weakens the pawn shield around the ${sideName(ctx.color)} king`, 'king-shield');
  }
  if (p.pawns) {
    if (p.pawns.isolatedCreated.length) {
      add(40, 'Pawn structure',
        `leaves the pawn on the ${p.pawns.isolatedCreated[0].file}-file isolated`, 'isolated');
    }
    if (p.pawns.doubledCreated.length) {
      add(39, 'Pawn structure', `creates a doubled pawn on the ${p.pawns.doubledCreated[0].file}-file`, 'doubled');
    }
  }
  if (p.backward?.pawns?.length) {
    add(38, 'Pawn structure', `leaves the pawn on ${p.backward.pawns[0].square} backward`, 'backward');
  }
  if (p.exchange && !p.exchange.favorable) {
    add(51, 'Unfavourable exchange',
      `loses material in the exchange (a ${NAME[p.exchange.piece]} for a ${NAME[p.exchange.captured]})`, 'exchange');
  }
  if (p.mobility?.kind === 'mobility-loss') {
    add(30, 'Passivity', `leaves the pieces with ${-p.mobility.delta} fewer legal moves`, 'passivity');
  }

  out.sort((a, b) => b.rank - a.rank);
  return out;
}

/* ----------------------------------------------------------- evaluation --- */

function evaluationFallback(ctx, positive) {
  const { before, after, color } = ctx;
  const side = sideName(color);
  const opp = sideName(ctx.opp);
  const bw = moverWin(before, color);
  const aw = moverWin(after, color);
  const bt = before?.text;
  const at = after?.text;
  if (positive) {
    if (after?.mate != null && mateFor(after, color)) return `the move forces mate in ${Math.abs(after.mate)}`;
    if (aw != null && aw >= 60) return `it keeps ${side}'s advantage${at ? ` (${at})` : ''}`;
    if (aw != null && aw >= 45) return `it keeps the position balanced${at ? ` (${at})` : ''}`;
    return `it is the engine's preferred continuation${at ? ` (${at})` : ''}`;
  }
  if (bw != null && aw != null && bt && at) {
    if (bw >= 60 && aw >= 45) return `gives back part of ${side}'s advantage (${bt} → ${at})`;
    if (bw >= 60 && aw < 45) return `throws away ${side}'s advantage (${bt} → ${at})`;
    if (bw >= 45 && aw < 45) return `gives ${opp} the upper hand (${bt} → ${at})`;
    if (bw < 45) return `makes an already difficult position worse (${bt} → ${at})`;
    return `lets the evaluation slip from ${bt} to ${at}`;
  }
  return `the evaluation drops against ${side}`;
}

/* ------------------------------------------------------- clause selection --- */

// Join at most two clauses, avoiding a second clause that only repeats a
// square already mentioned by the first (e.g. "forks ... on a8" + "traps
// the rook on a8").
function pickClauses(clauses, max = 2) {
  const picked = [];
  const usedSquares = new Set();
  for (const clause of clauses) {
    const squares = clause.text.match(/\b[a-h][1-8]\b/g) || [];
    const repeated = squares.length > 0 && squares.every((sq) => usedSquares.has(sq));
    if (repeated && picked.length) continue;
    picked.push(clause);
    for (const sq of squares) usedSquares.add(sq);
    if (picked.length >= max) break;
  }
  return picked;
}

function positiveText(clauses) {
  const picked = pickClauses(clauses, 2);
  return joinPhrases(picked.map((c) => c.text));
}

/* -------------------------------------------------------- alternatives --- */

function avoidPhrase(tag) {
  const map = {
    'Hanging piece': 'losing material',
    'Loses material': 'losing material',
    'Loses a pawn': 'losing a pawn',
    'Allows mate': 'allowing mate',
    'Back rank': 'the back-rank weakness',
    'Allows fork': 'allowing a fork',
    'Missed mate': 'missing the forced mate',
    'Stalemate': 'stalemating the opponent',
    'Pawn structure': 'weakening the pawn structure',
    'King safety': 'weakening king safety',
    'Castling': 'giving up castling',
    'Bishop pair': 'giving up the bishop pair',
    'Unfavourable exchange': 'the unfavourable exchange',
    'Passivity': 'passivity',
    'Overloaded defender': 'the overloaded defender',
    'Zwischenzug': 'allowing the in-between check',
    'Perpetual check': 'allowing perpetual check',
  };
  if (!tag) return null;
  return map[tag] || tag.toLowerCase();
}

function buildAlt(ctx, before, fallbackTag = null) {
  if (!before || !before.best) return null;
  const best = moveFromUci(ctx.fen, before.best);
  if (!best || best.lan === ctx.move.lan) return null;
  const synthetic = {
    ...before,
    pv: Array.isArray(before.pv) ? before.pv.slice(1) : [],
    pvSans: Array.isArray(before.pvSans) ? before.pvSans.slice(1) : [],
    best: Array.isArray(before.pv) ? before.pv[1] || null : null,
    bestSan: Array.isArray(before.pvSans) ? before.pvSans[1] || null : null,
    best2: Array.isArray(before.pv) ? before.pv[2] || null : null,
    best2San: Array.isArray(before.pvSans) ? before.pvSans[2] || null : null,
    lines: Array.isArray(before.lines)
      ? before.lines.map((l) => ({ ...l, pv: (l.pv || []).slice(1) }))
      : undefined,
  };
  const altCtx = buildContext(ctx.fen, best, before, synthetic, null, T.ctxBoard(ctx, 'before'));
  if (!altCtx) return null;
  const altA = analyzeAll(altCtx);
  const altClauses = positiveClauses(altCtx, altA);
  // If the played move walks into a forced mate the pre-move engine line did
  // not already have, the alternative is stronger partly because it stays out
  // of that forced-mate line.
  const beforeLostToMate = before.mate != null && !mateFor(before, ctx.color);
  const playedAllowsMate = ctx.after && ctx.after.mate != null && mateFor(ctx.after, ctx.opp);
  const avoidsMate = playedAllowsMate && !beforeLostToMate && ctx.move?.san
    ? `; unlike ${ctx.move.san}, it avoids allowing a forced mate`
    : '';
  let text = '';
  let tags = [];
  let basis = 'evaluation';
  if (altA.tactical.mate?.kind === 'mate') {
    const m = altA.tactical.mate;
    text = m.checkmateNow || m.in === 1 ? 'delivers checkmate' : `forces mate in ${m.in}`;
    tags = [m.in === 1 ? 'Checkmate' : 'Forced mate'];
    basis = 'tactical';
  } else if (altClauses.length) {
    text = positiveText(altClauses) + avoidsMate;
    tags = altClauses.slice(0, 3).map((c) => c.tag);
    basis = altClauses[0].rank >= 50 ? 'tactical' : 'positional';
  } else {
    const win = moverWin(before, ctx.color);
    const side = sideName(ctx.color);
    const evalText = before.text ? ` (${before.text})` : '';
    const afterText = ctx.after?.text;
    const comparison = avoidsMate && ctx.move?.san
      ? `, whereas ${ctx.move.san} allows a forced mate`
      : afterText && afterText !== before.text && ctx.move?.san
        ? `, whereas ${ctx.move.san} drops to ${afterText}`
        : '';
    const avoider = fallbackTag && !avoidsMate ? `avoids ${fallbackTag} and ` : '';
    if (win != null && win >= 60) text = `${avoider}keeps ${side}'s advantage${evalText}${comparison}`;
    else if (win != null && win >= 45) text = `${avoider}keeps the position balanced${evalText}${comparison}`;
    else text = `${avoider}gives ${side} the best practical chance${evalText}${comparison}`;
  }
  return {
    san: best.san,
    uci: best.lan,
    text,
    tags,
    basis,
    _analysis: altA,
  };
}

function goalFromAlt(alt) {
  if (!alt) return 'improve the position';
  if (alt._analysis?.tactical?.mate?.kind === 'mate') return 'force mate';
  if (alt.tags.some((x) => /Wins|Fork|Promotion|Skewer|Pin|Decoy|Deflection|Removal|Overloaded/.test(x))) {
    return 'win material';
  }
  if (alt._analysis?.tactical?.sacrifice?.sound) return 'launch a winning sacrifice';
  if (alt._analysis?.tactical?.perpetual?.by === 'mover' || alt._analysis?.tactical?.stalemate) {
    return 'force a draw';
  }
  return 'play a much stronger move';
}

/* --------------------------------------------------------------- public --- */

/**
 * @typedef {Object} ExplanationAlt
 * @property {string} san
 * @property {string} uci
 * @property {string} text
 * @property {string[]} tags
 * @property {'tactical'|'positional'|'evaluation'} basis
 */

/**
 * @typedef {Object} MoveExplanation
 * @property {string} cls
 * @property {string} text
 * @property {ExplanationAlt|null} alt
 * @property {string[]} tags
 * @property {'tactical'|'positional'|'evaluation'} basis
 * @property {{ positives: string[], negatives: string[] }} facts
 */

/**
 * Build a deterministic, local explanation for a graded chess move from real
 * board geometry, legal continuations, and cached Stockfish evaluation packs.
 * @param {{ fen: string, uci?: string, mark: Object, before?: Object|null, after?: Object|null, prevMark?: Object|null, move?: Object }} input
 * @returns {MoveExplanation|null}
 */
export function explainMove(input) {
  const { fen, uci, mark, before = null, after = null, prevMark = null, move: given } = input || {};
  if (!fen || !mark) return null;
  const uciText = uci || mark.uci || mark.lan ||
    (mark.from && mark.to ? mark.from + mark.to + (mark.promotion || '') : null);
  const move = given || moveFromUci(fen, uciText);
  if (!move) return null;
  let prevMove = null;
  if (prevMark) {
    const prevUci = prevMark.uci || prevMark.lan ||
      (prevMark.from && prevMark.to ? prevMark.from + prevMark.to : null);
    if (typeof prevUci === 'string' && prevUci.length >= 4) {
      prevMove = {
        color: prevMark.color, captured: prevMark.captured || null,
        from: prevUci.slice(0, 2), to: prevUci.slice(2, 4),
        promotion: prevUci[4] || undefined, flags: prevMark.flags || '',
        san: prevMark.san,
      };
    }
  }
  const ctx = buildContext(fen, move, before, after, prevMove);
  if (!ctx) return null;
  const A = analyzeAll(ctx);
  const t = A.tactical;
  const p = A.positional;
  const cls = mark.cls || 'best';
  const side = sideName(ctx.color);
  const opp = sideName(ctx.opp);
  const san = move.san;

  const badge = ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(cls);
  const posAll = positiveClauses(ctx, A);
  const negAll = badge ? negativeClauses(ctx, A, { bestSan: before?.bestSan || null }) : [];
  const alt = badge ? buildAlt(ctx, before, avoidPhrase(negAll[0]?.tag)) : null;

  let text = '';
  let tags = [];
  let basis = 'evaluation';

  const tagify = (list) => {
    const seen = new Set();
    const out = [];
    for (const x of list) {
      const tag = typeof x === 'string' ? x : x.tag;
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
    return out;
  };

  if (cls === 'brilliant') {
    const s = t.sacrifice;
    if (s?.sound) {
      basis = 'tactical';
      tags = tagify(['Sacrifice', s.exchangeSac ? 'Exchange sac' : 'Sacrifice', ...posAll]);
      if (s.mate != null) {
        if (t.mate?.checkmateNow || s.mate === 1) {
          text = s.exchangeSac
            ? `A sound exchange sacrifice! The ${NAME[s.piece]} on ${s.square} gives up the exchange and delivers mate.`
            : `A sound ${NAME[s.piece]} sacrifice! The ${NAME[s.piece]} on ${s.square} gives up material and delivers mate.`;
        } else if (s.exchangeSac) {
          const take = s.accepted && s.replySan ? `, but after ${s.replySan} takes it` : '';
          text = `A sound exchange sacrifice on ${s.square}: the rook goes for a minor piece${take}, ${side} still has a forced mate in ${s.mate}.`;
        } else {
          const take = s.accepted && s.replySan
            ? ` after ${s.replySan} takes the ${NAME[s.piece]}`
            : '';
          text = `A sound ${NAME[s.piece]} sacrifice on ${s.square}${take}: ${side} still has a forced mate in ${s.mate}.`;
        }
        tags = tagify(['Forced mate', ...tags]);
      } else if (s.exchangeSac) {
        const extra = t.pvMaterial && t.pvMaterial.ply > 0 ? `, recovering material with ${t.pvMaterial.san}` : '';
        text = `A sound exchange sacrifice on ${s.square}: the rook goes for a minor piece, but ${side} keeps ${keepTail(moverWin(after, ctx.color), side)}${extra}${shortEval(after) ? ` (${shortEval(after)})` : ''}.`;
      } else {
        const follow = t.pvMaterial && t.pvMaterial.ply > 0
          ? `, recovering material with ${t.pvMaterial.san}`
          : '';
        text = `A sound ${NAME[s.piece]} sacrifice on ${s.square}: ${opp} can win the ${NAME[s.piece]}, but ${side} ${follow ? follow.slice(2) : `still stands better`}${shortEval(after) ? ` (${shortEval(after)})` : ''}.`;
      }
      if (s.mate == null && t.pvMaterial && t.pvMaterial.ply === 0 && t.capture) {
        text = `A sound ${NAME[s.piece]} sacrifice on ${s.square} that keeps ${side} firmly on top${shortEval(after) ? ` (${shortEval(after)})` : ''}.`;
      }
    } else if (posAll.length) {
      basis = posAll[0].rank >= 50 ? 'tactical' : 'positional';
      text = `A brilliant, non-obvious move: ${san} ${positiveText(posAll)}${advantageTail(after, ctx.color)}.`;
      tags = tagify(posAll);
    } else {
      const win = moverWin(after, ctx.color);
      text = `A brilliant resource that keeps ${keepTail(win, side)}${after?.text ? ` (${after.text})` : ''}.`;
    }
  } else if (cls === 'great') {
    basis = posAll.length ? (posAll[0].rank >= 50 ? 'tactical' : 'positional') : 'evaluation';
    tags = tagify(posAll);
    const bestWin = moverWin(before, ctx.color);
    const secondWin = before?.secondWin != null
      ? (ctx.color === 'w' ? before.secondWin : 100 - before.secondWin)
      : null;
    const gap = bestWin != null && secondWin != null ? bestWin - secondWin : null;
    const accomplish = posAll.length ? positiveText(posAll) : '';
    const greatWin = moverWin(after, ctx.color);
    text = `This is the only top move that keeps ${side}'s ${greatWin != null && greatWin >= 85 ? 'winning advantage' : 'advantage'}`;
    text += accomplish ? `: ${san} ${accomplish}.` : '.';
    if (before?.best2San) {
      const drop = gap != null && gap >= 1 ? ` — a ${Math.round(gap)}% win-probability gap` : '';
      text += ` The next-best try, ${before.best2San}${before.best2Text ? ` (${before.best2Text})` : ''}, leaves ${opp} real chances${drop}.`;
    }
  } else if (cls === 'forced') {
    // The classifier's `forced` means the resulting position has exactly one
    // legal move for the opponent: the played move forces a unique reply.
    const replies = T.ctxBoard(ctx, 'after').moves({ verbose: true });
    const replySan = replies.length === 1 ? replies[0].san : null;
    basis = posAll.length ? (posAll[0].rank >= 50 ? 'tactical' : 'positional') : 'evaluation';
    tags = tagify([{ tag: 'Forced reply' }, ...posAll]);
    text = `${san} leaves ${opp} with only one legal move${replySan ? `: ${replySan}` : ''}`;
    if (posAll.length) text += `; it ${positiveText(posAll)}`;
    text += `${advantageTail(after, ctx.color) || (after?.text ? ` (${after.text})` : '')}.`;
  } else if (cls === 'book') {
    const opening = mark.opening;
    const principle = posAll.find((c) =>
      ['Development', 'Center control', 'Castling', 'Open file', 'Mobility'].includes(c.tag)
    );
    basis = principle ? 'positional' : 'evaluation';
    tags = tagify([{ tag: 'Book' }, ...(principle ? [principle] : [])]);
    const what = principle ? principle.text : null;
    if (opening) {
      text = `A known line of the ${opening}${what ? `: ${san} ${what}` : ` (${san})`}.`;
    } else {
      text = `A book move${what ? ` that ${what}` : ` (${san})`}.`;
    }
  } else if (cls === 'best') {
    basis = posAll.length ? (posAll[0].rank >= 50 ? 'tactical' : 'positional') : 'evaluation';
    tags = tagify(posAll);
    if (posAll.length) {
      const top = posAll[0];
      if (top.key === 'mate') {
        text = t.mate.checkmateNow || t.mate.in === 1
          ? `${san} delivers checkmate.`
          : `${san} forces mate in ${t.mate.in}.`;
      } else {
        text = `${san} is the engine's top choice: it ${positiveText(posAll)}${advantageTail(after, ctx.color)}.`;
      }
    } else {
      const win = moverWin(after, ctx.color);
      text = `${san} is the engine's top choice and keeps ${keepTail(win, side)}${after?.text ? ` (${after.text})` : ''}.`;
    }
  } else if (cls === 'excellent') {
    basis = posAll.length ? (posAll[0].rank >= 50 ? 'tactical' : 'positional') : 'evaluation';
    tags = tagify(posAll);
    const win = moverWin(after, ctx.color);
    if (posAll.length) {
      text = `A strong move: ${san} ${positiveText(posAll)}, keeping ${keepTail(win, side)}${after?.text ? ` (${after.text})` : ''}.`;
    } else {
      text = `${san} is a strong move that keeps ${keepTail(win, side)}${after?.text ? ` (${after.text})` : ''}.`;
    }
  } else if (cls === 'good') {
    basis = posAll.length ? (posAll[0].rank >= 50 ? 'tactical' : 'positional') : 'evaluation';
    tags = tagify(posAll);
    const win = moverWin(after, ctx.color);
    if (posAll.length) {
      text = `A solid move: ${san} ${positiveText(posAll)}, keeping ${keepTail(win, side)}${after?.text ? ` (${after.text})` : ''}.`;
    } else {
      text = `${san} is a solid move that keeps ${keepTail(win, side)}${after?.text ? ` (${after.text})` : ''}.`;
    }
  } else {
    // inaccuracy / mistake / miss / blunder
    // Tactical / material causes outrank pure positional concessions, and a
    // low-ranked positional note never replaces the evaluation change as the
    // headline reason for a large drop.
    const POSITIONAL_NEG = new Set([
      'castling-loss', 'bishop-pair-loss', 'king-shield', 'isolated',
      'doubled', 'backward', 'passivity',
    ]);
    const tacticalNeg = negAll.filter((c) => !POSITIONAL_NEG.has(c.key));
    const positionalNeg = negAll.filter((c) => POSITIONAL_NEG.has(c.key));
    const main = tacticalNeg[0] || null;
    basis = main ? (main.rank >= 50 ? 'tactical' : 'positional') : 'evaluation';
    tags = tagify(main ? negAll : [...tacticalNeg, ...positionalNeg, ...(alt?.tags || [])]);
    const label = CLASSES[cls]?.label?.toLowerCase() || cls;
    const positionalTail = (!main && positionalNeg[0] && positionalNeg[0].rank >= 40)
      ? `; it also ${positionalNeg[0].text}`
      : '';
    const negativePhrase = main
      ? main.text
      : `${evaluationFallback(ctx, false)}${positionalTail}`;
    if (cls === 'miss') {
      if (t.mate?.kind === 'missed-mate') {
        text = `Missed a forced mate: ${san} misses mate in ${t.mate.in}${before?.bestSan ? `; ${before.bestSan} would have forced it` : ''}.`;
      } else {
        const goal = alt ? goalFromAlt(alt) : 'improve the position';
        text = `Missed a chance to ${goal}: ${san} ${negativePhrase}.`;
      }
    } else {
      const article = /^[aeiou]/i.test(label) ? 'an' : 'a';
      text = `${san} is ${article} ${label} — it ${negativePhrase}.`;
      if (main && tacticalNeg[1] && tacticalNeg[1].rank >= 70 &&
          tacticalNeg[1].key !== main.key &&
          !(main.key === 'back-rank-mate' && tacticalNeg[1].key === 'allows-mate')) {
        text = text.replace(/\.$/, `; it also ${tacticalNeg[1].text}.`);
      }
      if (t.mate?.kind === 'missed-mate' && main && main.key !== 'missed-mate' &&
          main.key !== 'allows-mate' && main.key !== 'back-rank-mate') {
        text += ` ${before?.bestSan || 'Another move'} would have forced mate in ${t.mate.in}.`;
      }
    }
  }

  let uniqueTags = tagify(tags);
  if (uniqueTags.length > 1) uniqueTags = uniqueTags.filter((x) => x !== 'Book');

  const altOut = alt ? {
    san: alt.san,
    uci: alt.uci,
    text: alt.text,
    tags: alt.tags,
    basis: alt.basis,
  } : null;

  return {
    cls,
    text: text.replace(/\s+/g, ' ').trim(),
    alt: altOut,
    tags: uniqueTags,
    basis,
    facts: {
      positives: posAll.map((c) => c.key),
      negatives: negAll.map((c) => c.key),
    },
  };
}

// Cache key covering everything that can change an explanation. Engine
// configuration (depth / MultiPV) is reflected in the evaluation pack's
// win/text/best/PV values included in the key material.
export function explanationKey({ fen, uci, mark, before, after, prevMark }) {
  const evalBits = (e) => e ? [
    e.win ?? null, e.cp ?? null, e.mate ?? null, e.text || '',
    e.best || '', e.best2 || '', e.bestSan || '', e.best2San || '',
    e.bestText || '', e.best2Text || '', e.secondWin ?? null,
    ...(Array.isArray(e.pv) ? e.pv.slice(0, 4) : []),
    ...(Array.isArray(e.pvSans) ? e.pvSans.slice(0, 3) : []),
  ] : null;
  return JSON.stringify([
    fen, uci || mark?.uci || '', mark?.cls || '', mark?.opening || '',
    mark?.loss != null ? Math.round(mark.loss * 10) / 10 : null,
    evalBits(before), evalBits(after),
    prevMark?.uci || '', prevMark?.captured || '',
  ]);
}
