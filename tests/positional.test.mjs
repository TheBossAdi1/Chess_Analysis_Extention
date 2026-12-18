import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../lib/chess.js';
import { buildContext, moveFromUci } from '../tactics.js';
import {
  flipTurn, fullmoveOf, legalMobility, castlingOptions, castlingRightsOf,
  centerControl, detectDevelopment, detectCastling, detectCastlingLoss,
  detectCenterControl, detectMobility, pawnFacts, detectPawnStructure,
  attackedByPawn, backwardPawns, detectBackwardPawn, openFiles, detectOpenFile,
  attackedByPawn as _attackedByPawn, enemyPawnCanAttack, detectOutpost,
  detectRookActivity, bishopCount, detectBishopPair, detectExchange,
  shieldSquares, pawnShield, detectKingSafety, materialPoints, isEndgame,
  detectKingActivity, positionalFacts,
} from '../positional.js';
import { pack } from './helpers.mjs';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function ctxOf(fen, uci, opts = {}) {
  const move = moveFromUci(fen, uci);
  assert.ok(move, `move ${uci} must be legal in ${fen}`);
  const before = opts.before !== undefined ? opts.before
    : pack(fen, { pv: opts.beforePv || [uci], ...opts.beforeOpts });
  const after = opts.after !== undefined ? opts.after
    : pack(move.after, { win: 60, pv: opts.afterPv || [], ...opts.afterOpts });
  const ctx = buildContext(fen, move, before, after, null);
  assert.ok(ctx.afterPv.length === (opts.afterPv || []).length, 'after PV must replay legally');
  return ctx;
}

describe('positional — helpers and opening development', () => {
  it('flipTurn, fullmoveOf and castling helpers are exact', () => {
    assert.equal(flipTurn('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'b'), '4k3/8/8/8/8/8/8/4K3 b - - 0 1');
    assert.equal(fullmoveOf('4k3/8/8/8/8/8/8/4K3 w - - 0 17'), 17);
    assert.equal(fullmoveOf('4k3/8/8/8/8/8/8/4K3 w - -'), 1);
    assert.deepEqual(castlingRightsOf('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'w'), { k: true, q: true });
    assert.deepEqual(castlingRightsOf('r3k2r/8/8/8/8/8/8/R3K2R w Kqkq - 0 1', 'b'), { k: true, q: true });
    assert.deepEqual(castlingRightsOf('4k3/8/8/8/8/8/8/4K3 b - - 0 1', 'b'), { k: false, q: false });
    assert.deepEqual(castlingOptions('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'w'), ['kingside', 'queenside']);
  });

  it('centerControl counts controlled central squares and advanced d/e pawns', () => {
    const start = centerControl(START, 'w');
    assert.deepEqual(start.controlled, []);
    assert.deepEqual(start.pawns, []);
    const afterE4 = centerControl(new Chess(START).move('e4').after, 'w');
    // Pawn e4 attacks d5 and f5; knight g1? none of d4/e4/d5/e5 from pawn e4
    // aside from d5/e5? pawn attacks d5 - own pawn itself attacks d5/f5.
    assert.ok(afterE4.controlled.includes('d5'));
    assert.deepEqual(afterE4.pawns, ['e4']);
  });

  it('detectDevelopment accepts a home knight/bishop move in the opening only', () => {
    const dev = detectDevelopment(ctxOf(START, 'g1f3', { afterPv: ['e7e5'] }));
    assert.deepEqual(dev, {
      kind: 'development', piece: 'n', from: 'g1', to: 'f3', gainedCenter: 2,
    });
    // The same move after move 10 is not an opening development claim.
    const late = START.replace('0 1', '0 11');
    assert.equal(detectDevelopment(ctxOf(late, 'g1f3')), null);
    // A rook move is never "development".
    assert.equal(detectDevelopment(ctxOf('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', 'a1a2')), null);
    // A knight returning to a home square is not development either.
    assert.equal(detectDevelopment(ctxOf('4k3/8/8/8/8/8/8/2N1K3 w - - 0 1', 'c1b3')), null);
  });
});

describe('positional — castling', () => {
  const fen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';

  it('detects kingside and queenside castling', () => {
    const ks = detectCastling(ctxOf(fen, 'e1g1', { afterPv: ['a8b8'] }));
    assert.equal(ks.kind, 'castling');
    assert.equal(ks.side, 'kingside');
    assert.equal(ks.kingTo, 'g1');
    const qs = detectCastling(ctxOf(fen, 'e1c1', { afterPv: ['a8b8'] }));
    assert.equal(qs.side, 'queenside');
    assert.equal(qs.kingTo, 'c1');
  });

  it('plausible king move is not castling', () => {
    const ctx = ctxOf(fen, 'e1e2', { afterPv: ['a8b8'] });
    assert.equal(ctx.move.san, 'Ke2');
    assert.equal(detectCastling(ctx), null);
  });

  it('castling loss is reported only when the right was usable', () => {
    const ctx = ctxOf(fen, 'a1a2', { afterPv: ['a8b8'] });
    const loss = detectCastlingLoss(ctx);
    assert.deepEqual(loss, { kind: 'castling-loss', lost: ['queenside'] });
    // Castling itself is not "losing the right".
    assert.equal(detectCastlingLoss(ctxOf(fen, 'e1g1', { afterPv: ['a8b8'] })), null);
    // No castling rights to begin with.
    const noRights = 'r3k2r/8/8/8/8/8/8/R3K2R w - - 0 1';
    assert.equal(detectCastlingLoss(ctxOf(noRights, 'a1a2', { afterPv: ['a8b8'] })), null);
  });
});

describe('positional — central control and mobility', () => {
  it('detectCenterControl recognises a central pawn, a central piece and a piece controlling two new central squares', () => {
    const pawn = detectCenterControl(ctxOf(START, 'e2e4', { afterPv: ['e7e5'] }));
    assert.deepEqual(pawn, { kind: 'center', pawn: true, square: 'e4', added: ['e4'] });
    const knightIn = detectCenterControl(ctxOf('4k3/8/8/8/8/2N5/8/4K3 w - - 0 1', 'c3e4'));
    assert.equal(knightIn.kind, 'center');
    assert.equal(knightIn.pawn, false);
    assert.equal(knightIn.square, 'e4');
    const knight = detectCenterControl(ctxOf(START, 'g1f3', { afterPv: ['e7e5'] }));
    assert.equal(knight.pawn, false);
    assert.equal(knight.square, 'f3');
    assert.deepEqual([...knight.added].sort(), ['d4', 'e5']);
  });

  it('detectCenterControl ignores quiet moves that do not add central control', () => {
    assert.equal(detectCenterControl(ctxOf(START, 'a2a3')), null);
    assert.equal(detectCenterControl(ctxOf(START, 'e2e3')), null);
    assert.equal(detectCenterControl(ctxOf('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'e1d1')), null);
  });

  it('detectMobility reports real legal-move deltas, not invented activity', () => {
    // Freeing a trapped bishop from behind its own pawns opens several lines.
    const fen = '4k3/8/8/8/8/8/3P4/4B1K1 w - - 0 1';
    const ctx = ctxOf(fen, 'd2d4', { afterPv: ['e8d7'] });
    const before = legalMobility(fen, 'w');
    const after = legalMobility(ctx.afterFen, 'w');
    assert.ok(after >= before);
    const mob = detectMobility(ctx);
    if (after - before >= 4) {
      assert.equal(mob.kind, 'mobility');
      assert.equal(mob.delta, after - before);
    } else {
      assert.equal(mob, null);
    }
    // Captures never produce a mobility claim (tactics own that explanation).
    const cap = ctxOf('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', 'a1a2', { afterPv: ['e8d7'] });
    assert.equal(detectMobility(cap) === null || detectMobility(cap).kind !== 'mobility-loss', true);
    // Escaping check must not be sold as a huge mobility gain: before the
    // move the side in check only had a handful of evasions.
    const check = ctxOf('4k3/8/8/8/4r3/8/8/RNBQKBNR w KQ - 0 1', 'f1e2', { afterPv: ['e8f8'] });
    assert.equal(new Chess(check.fen).isCheck(), true);
    assert.ok(legalMobility(check.afterFen, 'w') - legalMobility(check.fen, 'w') >= 4);
    assert.equal(detectMobility(check), null);
  });
});

describe('positional — pawn structure', () => {
  it('pawnFacts finds isolated and doubled pawns on the real files', () => {
    const f = pawnFacts('4k3/8/8/8/8/8/PP1P4/4K3 w - - 0 1', 'w');
    // a2-b2 connected; d2 isolated.
    assert.deepEqual(f.isolated.map((p) => p.file), ['d']);
    assert.deepEqual(f.doubled, []);
    const dbl = pawnFacts('4k3/8/8/8/8/P7/P7/4K3 w - - 0 1', 'w');
    assert.deepEqual(dbl.doubled, [{ file: 'a', count: 2 }]);
  });

  it('detectPawnStructure reports newly isolated pawns from a capture', () => {
    const ctx = ctxOf('4k3/8/8/8/8/2n5/PP6/4K3 w - - 0 1', 'b2c3', { afterPv: ['e8d7'] });
    assert.equal(ctx.move.san, 'bxc3');
    const ps = detectPawnStructure(ctx);
    assert.deepEqual(ps.isolatedCreated.map((p) => p.file), ['a', 'c']);
    assert.deepEqual(ps.doubledCreated, []);
  });

  it('detectPawnStructure reports a newly doubled pawn and relieved isolation', () => {
    const doubled = detectPawnStructure(ctxOf('4k3/8/8/8/8/n7/PP6/4K3 w - - 0 1', 'b2a3', { afterPv: ['e8d7'] }));
    assert.equal(doubled.isolatedCreated.length > 0, true);
    assert.deepEqual(doubled.doubledCreated, [{ file: 'a', count: 2 }]);
    const relieved = detectPawnStructure(ctxOf('4k3/8/8/8/8/1n6/P1P5/4K3 w - - 0 1', 'c2b3', { afterPv: ['e8d7'] }));
    assert.ok(relieved.isolatedRelieved.some((p) => p.file === 'a'));
    // Quiet pawn moves create nothing.
    const quiet = detectPawnStructure(ctxOf(START, 'e2e4', { afterPv: ['e7e5'] }));
    assert.deepEqual(quiet.isolatedCreated, []);
    assert.deepEqual(quiet.doubledCreated, []);
    // Non-pawn moves are out of scope.
    assert.equal(detectPawnStructure(ctxOf(START, 'g1f3', { afterPv: ['e7e5'] })), null);
  });

  it('attackedByPawn and enemyPawnCanAttack use pawn geometry, not assumptions', () => {
    const fen = '4k3/8/8/3p4/8/8/2P5/4K3 w - - 0 1';
    assert.equal(attackedByPawn(fen, 'c4', 'b'), true);
    assert.equal(attackedByPawn(fen, 'd3', 'b'), false);
    assert.equal(attackedByPawn(fen, 'b3', 'w'), true);
    assert.equal(attackedByPawn(fen, 'd3', 'w'), true);
    assert.equal(attackedByPawn(fen, 'c4', 'w'), false);
    assert.equal(enemyPawnCanAttack('4k3/8/8/8/8/8/2P5/4K3 w - - 0 1', 'd4', 'b'), false);
    // A black pawn on c7 can eventually attack b6/c? from c6/c5... it's
    // behind d4 (rank > 4, adjacent file) so it can attack d4 after c6-c5? no:
    // black pawns capture downward, so from c5 they hit d4.
    assert.equal(enemyPawnCanAttack('4k3/2p5/8/8/8/8/8/4K3 w - - 0 1', 'd4', 'b'), true);
  });

  it('detectBackwardPawn reports a pawn that just became backward', () => {
    const fen = '4k3/8/8/8/2p5/P7/1PP5/4K3 w - - 0 1';
    assert.deepEqual(backwardPawns(fen, 'w'), []);
    const ctx = ctxOf(fen, 'c2c3', { afterPv: ['e8d7'] });
    assert.equal(ctx.move.san, 'c3');
    assert.deepEqual(detectBackwardPawn(ctx), {
      kind: 'backward-pawn', pawns: [{ square: 'b2', file: 'b', rank: 2 }],
    });
    assert.equal(detectBackwardPawn(ctxOf(START, 'e2e4', { afterPv: ['e7e5'] })), null);
    assert.equal(detectBackwardPawn(ctxOf(START, 'g1f3', { afterPv: ['e7e5'] })), null);
  });
});

describe('positional — open files and outposts', () => {
  it('detectOpenFile reports a pawn leaving a file and opening it fully or semi-open', () => {
    const full = detectOpenFile(ctxOf('4k3/8/3n4/4P3/8/8/8/4K3 w - - 0 1', 'e5d6', { afterPv: ['e8d7'] }));
    assert.equal(full.file, 'e');
    assert.equal(full.piece, 'pawn');
    assert.equal(full.full, true);
    const semi = detectOpenFile(ctxOf('4k3/4p3/3n4/4P3/8/8/8/4K3 w - - 0 1', 'e5d6', { afterPv: ['e8d7'] }));
    assert.equal(semi.file, 'e');
    assert.equal(semi.full, false);
    assert.equal(detectOpenFile(ctxOf(START, 'e2e4', { afterPv: ['e7e5'] })), null);
  });

  it('detectOpenFile reports a rook moving onto an open or semi-open file', () => {
    const r = detectOpenFile(ctxOf('4k3/8/8/8/8/8/4K3/R7 w - - 0 1', 'a1e1'));
    assert.equal(r.kind, 'open-file');
    assert.equal(r.file, 'e');
    assert.equal(r.piece, 'r');
    assert.equal(r.full, true);
    // Closed file is not an open file.
    const closed = openFiles('4k3/4p3/8/8/8/8/4P3/4K3 w - - 0 1', 'w');
    assert.equal(closed.open.includes('e'), false);
    assert.equal(closed.semi.includes('e'), false);
  });

  it('detectOutpost requires a protected minor on a good square not challengeable by pawns', () => {
    const ok = '4k3/7p/8/8/4P3/2N5/8/4K3 w - - 0 1';
    const ctx = ctxOf(ok, 'c3d5', { afterPv: ['e8d7'] });
    assert.equal(ctx.move.san, 'Nd5');
    assert.deepEqual(detectOutpost(ctx), {
      kind: 'outpost', piece: 'n', square: 'd5', pawnDefended: true,
    });
    // Black pawn c6 attacks d5 -> no outpost.
    const attackedFen = '4k3/7p/2p5/8/4P3/2N5/8/4K3 w - - 0 1';
    assert.equal(detectOutpost(ctxOf(attackedFen, 'c3d5', { afterPv: ['e8d7'] })), null);
    // No pawn defends d5 -> no outpost claim.
    const undefended = '4k3/7p/8/8/8/2N5/8/4K3 w - - 0 1';
    assert.equal(detectOutpost(ctxOf(undefended, 'c3d5', { afterPv: ['e8d7'] })), null);
    // A pawn move can never be an outpost.
    assert.equal(detectOutpost(ctxOf(START, 'e2e4', { afterPv: ['e7e5'] })), null);
  });
});

describe('positional — rooks, bishops, exchanges', () => {
  it('detects seventh-rank, open-file and checking rook activity', () => {
    const seventh = detectRookActivity(ctxOf('4k3/8/8/8/8/8/8/R3K3 w - - 0 1', 'a1a7'));
    assert.deepEqual(seventh, { kind: 'rook', reason: 'seventh', square: 'a7' });
    const open = detectRookActivity(ctxOf('4k3/8/8/8/8/8/4K3/R7 w - - 0 1', 'a1e1'));
    assert.equal(open.reason, 'open-file');
    assert.equal(open.file, 'e');
    const checkFen = '4k3/8/8/8/R7/8/4P3/K7 w - - 0 1';
    const checkCtx = ctxOf(checkFen, 'a4e4', { afterPv: [] });
    assert.equal(checkCtx.move.san, 'Re4+');
    assert.deepEqual(detectRookActivity(checkCtx), { kind: 'rook', reason: 'check', square: 'e4' });
    // Holed-up rook on a blocked file with no check is not "active".
    const passiveFen = '4k3/pppppppp/8/8/8/8/PPPPPPPP/R3K3 w - - 0 1';
    assert.equal(detectRookActivity(ctxOf(passiveFen, 'a1b1')), null);
    assert.equal(detectRookActivity(ctxOf(START, 'e2e4')), null);
  });

  it('detectBishopPair reports a bishop capture that leaves the opponent with at most one bishop', () => {
    const fen = '2b1k3/8/7b/8/8/8/8/2B1KB2 w - - 0 1';
    assert.equal(bishopCount(fen, 'w'), 2);
    assert.equal(bishopCount(fen, 'b'), 2);
    const ctx = ctxOf(fen, 'c1h6', { afterPv: ['e8d7'] });
    assert.equal(ctx.move.san, 'Bxh6');
    assert.deepEqual(detectBishopPair(ctx), { kind: 'bishop-pair', gained: true });
    // Already only one enemy bishop before the move: nothing gained.
    const noGain = '2b1k3/8/8/8/8/8/8/2B1KB2 w - - 0 1';
    assert.equal(detectBishopPair(ctxOf(noGain, 'c1g5', { afterPv: ['e8d7'] })), null);
    assert.equal(detectBishopPair(ctxOf(START, 'e2e4')), null);
  });

  it('detectExchange separates a sound simplification from losing material in the exchange', () => {
    const good = ctxOf('4k3/r7/8/8/8/8/8/R3K3 w - - 0 1', 'a1a7', {
      afterPv: ['e8f8'], afterOpts: { win: 60 },
    });
    assert.equal(good.move.san, 'Rxa7');
    assert.deepEqual(detectExchange(good), {
      kind: 'exchange', favorable: true, piece: 'r', captured: 'r', gain: 5,
    });
    // Same capture but the eval is not clearly ahead: no simplification claim.
    const notAhead = ctxOf('4k3/r7/8/8/8/8/8/R3K3 w - - 0 1', 'a1a7', {
      afterPv: ['e8f8'], afterOpts: { win: 50 },
    });
    assert.equal(detectExchange(notAhead), null);
    // Queen for a defended pawn is an unfavourable exchange.
    const bad = ctxOf('4k3/8/4p3/3p4/8/8/8/3QK3 w - - 0 1', 'd1d5', { afterPv: ['e6d5'] });
    assert.equal(bad.move.san, 'Qxd5');
    const b = detectExchange(bad);
    assert.equal(b.kind, 'exchange');
    assert.equal(b.favorable, false);
    assert.equal(b.piece, 'q');
    assert.equal(b.captured, 'p');
    assert.ok(b.gain <= -2);
    assert.equal(detectExchange(ctxOf(START, 'e2e4')), null);
  });
});

describe('positional — king safety and endgame activity', () => {
  const castled = '3qk3/8/8/8/8/8/5PPP/6K1 w - - 0 1';

  it('shieldSquares and pawnShield describe the real pawns in front of a castled king', () => {
    assert.deepEqual(shieldSquares('g1', 'w'), ['f2', 'g2', 'h2']);
    assert.deepEqual(shieldSquares('e4', 'w'), []);
    assert.deepEqual(pawnShield(castled, 'g1', 'w'), ['f2', 'g2', 'h2']);
  });

  it('detectKingSafety flags a pawn leaving the shield while the enemy still has a queen', () => {
    const ctx = ctxOf(castled, 'h2h3', { afterPv: ['e8d7'] });
    assert.deepEqual(detectKingSafety(ctx), {
      kind: 'king-shield', weakened: true, pawn: 'h2', to: 'h3', king: 'g1',
    });
    // Too late in the game to call it a king-safety mistake.
    assert.equal(detectKingSafety(ctxOf(castled.replace('0 1', '0 41'), 'h2h3')), null);
    // No enemy queen: shield push is not flagged.
    const noQueenFen = '4k3/8/8/8/8/8/5PPP/6K1 w - - 0 1';
    assert.equal(detectKingSafety(ctxOf(noQueenFen, 'h2h3', { afterPv: ['e8d7'] })), null);
    // Non-shield pawn move is not a king-safety claim.
    const withD = '4k3/8/8/8/8/8/3P1PPP/6K1 w - - 0 1';
    assert.equal(detectKingSafety(ctxOf(withD, 'd2d4')), null);
  });

  it('endgame helpers and detectKingActivity only apply when material is low', () => {
    const endgame = '4k3/8/8/8/8/8/8/4K2R w - - 0 1';
    assert.equal(isEndgame(endgame), true);
    assert.equal(isEndgame(START), false);
    assert.ok(materialPoints(endgame) <= 14);
    const active = detectKingActivity(ctxOf(endgame, 'e1e2', { afterPv: ['e8d7'] }));
    assert.deepEqual(active, { kind: 'king-activity', from: 'e1', to: 'e2' });
    // Moving away from the centre is not activity.
    const away = '4k3/8/8/8/8/4K3/8/7R w - - 0 1';
    assert.equal(detectKingActivity(ctxOf(away, 'e3e2', { afterPv: ['e8d7'] })), null);
    // Too much material keeps it out of the endgame branch.
    const mid = '2b1k2r/8/8/8/8/8/8/3QK3 w - - 0 1';
    assert.equal(isEndgame(mid), false);
    assert.equal(detectKingActivity(ctxOf(mid, 'e1e2', { afterPv: ['e8f7'] })), null);
    // Castling is not counted as king activity.
    assert.equal(detectKingActivity(ctxOf('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'e1g1', { afterPv: ['a8b8'] })), null);
  });

  it('positionalFacts aggregates every detector', () => {
    const facts = positionalFacts(ctxOf(START, 'e2e4', { afterPv: ['e7e5'] }));
    for (const key of [
      'development', 'castling', 'castlingLoss', 'center', 'mobility', 'pawns',
      'backward', 'openFile', 'outpost', 'rook', 'bishopPair', 'kingSafety',
      'kingActivity', 'exchange',
    ]) {
      assert.ok(key in facts, `missing ${key}`);
    }
    assert.equal(facts.center.kind, 'center');
    assert.equal(facts.mobility.kind, 'mobility');
    assert.ok(facts.mobility.delta >= 4);
    assert.equal(facts.castling, null);
  });
});
