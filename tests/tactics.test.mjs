import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Chess, SQUARES } from '../lib/chess.js';
import {
  VALUE, buildContext, moveFromUci, replay, capturedSquareOf,
  hanging, ownHanging, oppHanging, pvMaterial, captureGain,
  forkAt, detectFork, detectOppFork,
  pinsAgainst, skewersBy, detectPin, detectSkewer,
  detectDiscovered, detectCheck, detectDoubleCheck,
  backRankVulnerability, detectBackRank,
  trappedPieces, detectTrapped,
  soleDefended, overloadedDefenders, detectOverloaded,
  detectRemovalOfDefender, detectDeflection, detectDecoy, detectZwischenzug,
  detectSacrifice, detectPromotion, isPassedPawn, detectPassedPawn,
  detectMate, detectStalemate, detectPerpetual, replyInfo,
} from '../tactics.js';
import { pack, sanOf } from './helpers.mjs';

function ctxOf(fen, uci, opts = {}) {
  const move = moveFromUci(fen, uci);
  assert.ok(move, `move ${uci} must be legal in ${fen}`);
  const before = opts.before !== undefined ? opts.before
    : pack(fen, { pv: opts.beforePv || [uci], ...opts.beforeOpts });
  const after = opts.after !== undefined ? opts.after
    : pack(move.after, { win: 60, pv: opts.afterPv || [], ...opts.afterOpts });
  const ctx = buildContext(fen, move, before, after, opts.prevMove || null);
  assert.ok(ctx.afterPv.length === (opts.afterPv || []).length, 'after PV must replay legally');
  return ctx;
}

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

describe('tactics — material, hanging pieces and PV evidence', () => {
  it('hanging() finds undefended pieces and ignores defended ones', () => {
    const loose = hanging('4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', 'w');
    assert.equal(loose.length, 0);
    // Undefended black queen on a8 is attacked by White's rook on a1.
    const black = hanging('q3k3/8/8/8/8/8/8/R3K3 w - - 0 1', 'b');
    assert.ok(black.some((h) => h.square === 'a8' && h.type === 'q' && h.evaluation === 9));
    // A rook defended by an equal rook cannot be won, so it is not hanging.
    const defended = hanging('rr5k/8/8/8/8/8/8/R6K w - - 0 1', 'b');
    assert.equal(defended.some((h) => h.square === 'a8'), false);
  });

  it('ownHanging marks only pieces newly left en prise', () => {
    const fen = '4k3/8/4p3/8/8/2N5/PPPP1PPP/4K3 w - - 0 1';
    const ctx = ctxOf(fen, 'c3d5', { afterPv: ['e6d5'], afterOpts: { win: 25 } });
    const own = ownHanging(ctx);
    // The pawn on e6 attacks d5 and wins the knight after Nd5.
    assert.ok(own.some((h) => h.square === 'd5' && h.type === 'n' && h.fresh));
    // Already-hanging pieces are not marked "fresh".
    const fen2 = '4k3/8/8/8/8/8/8/2q1K3 w - - 0 1';
    const c2 = new Chess(fen2);
    c2.move('Kf2');
    assert.equal(ownHanging(buildContext(fen2, 'e1f2', pack(fen2), pack(c2.fen()))).length, 0);
  });

  it('oppHanging and captureGain report real material on the board', () => {
    const fen = '4k3/4q3/8/8/8/8/4R3/4K3 w - - 0 1';
    // Re2xe7+ captures the queen; SEE is positive.
    const ctx = ctxOf(fen, 'e2e7', { afterPv: ['e8d8'] });
    // The queen is defended by the king, so the rook's net gain is 9 - 5 = 4.
    assert.equal(captureGain(ctx).gain, 4);
    assert.equal(captureGain(ctx).type, 'q');
    assert.equal(ctx.move.san, 'Rxe7+');
    const quiet = ctxOf(START, 'e2e4', { afterPv: ['e7e5'] });
    assert.equal(captureGain(quiet), null);
    assert.ok(oppHanging(quiet).length === 0);
  });

  it('pvMaterial follows the engine line, not a guess', () => {
    // After Nf3, the PV's ...? White's next capture in the PV wins a pawn;
    // the capture is legal and only credited because the PV contains it.
    const fen = '4k3/8/8/8/4p3/8/4N3/4K3 w - - 0 1';
    // Knight e2 can take? No; use a hanging pawn reachable next move:
    const fen2 = '4k3/8/8/8/8/4p3/4N3/4K3 w - - 0 1';
    const ctx = ctxOf(fen2, 'e2c3', { afterPv: ['e8d7', 'c3d5'] });
    const pm = pvMaterial(ctx);
    // c3-d5 does not capture in this line, so no material claim is invented.
    assert.equal(pm, null);
  });
});

describe('tactics — forks', () => {
  it('detects a knight fork of king and rook (Nc7+)', () => {
    const fen = 'r3k3/pp3ppp/8/1N6/8/8/PP3PPP/4K3 w - - 0 1';
    const ctx = ctxOf(fen, 'b5c7', { afterPv: ['e8d7'] });
    const fork = detectFork(ctx);
    assert.ok(fork);
    assert.equal(fork.king, true);
    const squares = fork.targets.map((t) => t.square).sort();
    assert.deepEqual(squares, ['a8', 'e8']);
    assert.ok(fork.bestGain >= 4);
  });

  it('rejects a "fork" whose forker can be captured and targets are defended', () => {
    // Knight d4 attacks c6 and e6 knights, both defended by the b7/d7 pawns,
    // and black can take the knight with c6/d7 pawns? SEE on d4 is not free.
    const fen = '4k3/1p1p4/2n1n3/8/3N4/2P1P3/8/4K3 w - - 0 1';
    assert.equal(forkAt(fen, 'd4', 'w'), null);
  });

  it('detectOppFork finds the opponent reply fork in the PV', () => {
    // After a careless move, Black replies Nc2+ forking king and rook.
    const fen = '4k3/8/8/8/4n3/8/3PPP2/R3K3 b - - 0 1';
    // Black to move Nc2+? knight e4 to c2? knight e4-c3/d2/f2/g3/g5/f6/d6/c5.
    // Use a rook on a1 and king e1: ...Nd3+? knight c5? Construct direct:
    const f2 = '4k3/8/8/2n5/8/8/3PPP2/R3K3 w - - 0 1';
    // White plays a neutral move, Black's PV reply Nb3? fork rook a1 and ? no.
    // Direct fork PV: black knight c5-d3+ forks Ke1 and Ra1? Nd3 attacks b2,c1,f2,f4,e5,c5,b4,e1 -> king e1 and pawn f2, not rook.
    // Knight c2 attacks a1 rook and e1 king: black knight e3-c2+.
    const f3 = '4k3/8/8/8/8/4n3/3PPP2/R3K3 w - - 0 1';
    const ctx = ctxOf(f3, 'd2d4', { afterPv: ['e3c2'], afterOpts: { win: 30 } });
    const of = detectOppFork(ctx);
    assert.ok(of);
    assert.equal(of.reply, 'Nc2+');
    assert.equal(of.king, true);
    assert.ok(of.targets.some((t) => t.square === 'a1'));
  });
});

describe('tactics — pins and skewers', () => {
  it('detects an absolute pin created by Re1', () => {
    const fen = '4k3/4n3/8/8/8/8/8/R6K w - - 0 1';
    const ctx = ctxOf(fen, 'a1e1', { afterPv: ['e8f7'] });
    const pins = detectPin(ctx);
    assert.ok(pins && pins.length);
    assert.equal(pins[0].square, 'e7');
    assert.equal(pins[0].behind.type, 'k');
    assert.equal(pins[0].absolute, true);
  });

  it('ignores a relative pin to a minor piece unless the PV exploits it', () => {
    // Re1 pins the e3 pawn to the knight on e4, but the pin alone is not
    // reported as a cause.
    const fen = '4k3/8/8/8/4n3/4p3/8/R6K w - - 0 1';
    const ctx = ctxOf(fen, 'a1e1', { afterPv: ['e8f7'] });
    assert.equal(detectPin(ctx), null);
    // The same pin becomes relevant when the engine PV captures the pinned pawn.
    const ctx2 = ctxOf(fen, 'a1e1', { afterPv: ['e8f7', 'e1e3'] });
    const pins2 = detectPin(ctx2);
    assert.ok(pins2 && pins2.some((p) => p.square === 'e3' && p.pvCapture));
  });

  it('detects a skewer of king and rook (Re1)', () => {
    const fen = '4r3/8/8/4k3/8/8/8/R6K w - - 0 1';
    const ctx = ctxOf(fen, 'a1e1', { afterPv: ['e5d5'], afterOpts: { win: 70 } });
    const skewers = detectSkewer(ctx);
    assert.ok(skewers && skewers.length);
    assert.equal(skewers[0].front.type, 'k');
    assert.equal(skewers[0].back.square, 'e8');
    assert.equal(skewers[0].check, true);
  });

  it('does not report an irrelevant skewer of knight to pawn', () => {
    const fen = 'k7/4p3/8/4n3/8/8/8/R6K w - - 0 1';
    assert.equal(skewersBy(fen, 'w').some((s) => s.front.square === 'e5'), false);
    const ctx = ctxOf(fen, 'a1e1', { afterPv: ['a8b7'] });
    // Re1 lines up rook - knight e5 - pawn e8, but with no PV capture and no
    // valuable front piece this skewer is not relevant enough to report.
    assert.equal(detectSkewer(ctx), null);
  });
});

describe('tactics — discovered attacks and double check', () => {
  it('detects a discovered check when the blocker moves off the ray', () => {
    const fen = '8/8/7k/8/8/8/3N4/2B4K w - - 0 1';
    const ctx = ctxOf(fen, 'd2f3', { afterPv: ['h6g6'] });
    const d = detectDiscovered(ctx);
    assert.ok(d && d.check);
    assert.equal(d.discoveries[0].slider.square, 'c1');
    assert.equal(d.discoveries[0].target.square, 'h6');
  });

  it('does not invent a discovered attack when the ray was already open', () => {
    // Bishop c1 already attacks h6; moving the unrelated knight e1 is not
    // a discovered attack.
    const fen = '8/8/7k/8/8/8/8/2B1N2K w - - 0 1';
    const ctx = ctxOf(fen, 'e1g2', { afterPv: ['h6g6'] });
    assert.equal(detectDiscovered(ctx), null);
  });

  it('detects double check (moved piece checks + discovered check)', () => {
    const fen = '7k/8/8/4N3/8/8/1B6/7K w - - 0 1';
    const ctx = ctxOf(fen, 'e5f7', { afterPv: ['h8g8'] });
    const d = detectDoubleCheck(ctx);
    assert.ok(d);
    assert.deepEqual(d.checkers.sort(), ['b2', 'f7']);
    assert.equal(detectCheck(ctx), true);
  });

  it('single check is not double check', () => {
    const ctx = ctxOf('7k/8/8/8/8/8/8/R3K3 w - - 0 1', 'a1a8', { afterPv: ['h8g7'] });
    assert.equal(ctx.move.san, 'Ra8+');
    assert.equal(detectCheck(ctx), true);
    assert.equal(detectDoubleCheck(ctx), null);
  });
});

describe('tactics — back rank', () => {
  it('identifies back-rank mates (invasion attack)', () => {
    const fen = '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1';
    const after = pack('6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1', { win: 100, mate: 1, pv: ['e1e8'] });
    const move = moveFromUci(fen, 'e1e8');
    const ctx = buildContext(fen, move, pack(fen, { win: 60, pv: ['e1e8'] }), pack(move.after, { win: 100, mate: 1, pv: [] }));
    assert.equal(ctx.move.san, 'Re8#');
    const br = detectBackRank(ctx);
    assert.equal(br.kind, 'attack');
    assert.equal(br.check, true);
  });

  it('identifies a weakening move punished by a back-rank mate in the PV', () => {
    // 1.g3?? allows Rxf1# because the bishop on b5 covers f1, the bishop on
    // e4 covers g2/h1 once g2 leaves, and the rook on e1 hits f1.
    const fen = '6k1/8/8/1b6/4b3/8/5PPP/4rNK1 w - - 0 1';
    const move = moveFromUci(fen, 'g2g3');
    assert.ok(move);
    const before = pack(fen, { win: 45, text: '-0.4', pv: ['g2g3'] });
    const after = pack(move.after, { win: 5, mate: -1, text: '-M1', pv: ['e1f1'] });
    const ctx = buildContext(fen, move, before, after);
    assert.equal(ctx.move.san, 'g3');
    assert.equal(new Chess(ctx.afterFen).isCheck(), false);
    assert.equal(new Chess(replay(move.after, ['e1f1']).at(-1).after).isCheckmate(), true);
    const br = detectBackRank(ctx);
    assert.ok(br);
    assert.equal(br.kind, 'weakens');
    assert.equal(br.reply, 'Rxf1#');
  });

  it('does not report a normal quiet move as back-rank weakness', () => {
    const ctx = ctxOf('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'e1e2', { afterPv: ['e8e7'] });
    assert.equal(detectBackRank(ctx), null);
  });
});

describe('tactics — trapped pieces, overload, removal, deflection, decoy', () => {
  it('trappedPieces detects a hanging piece with no safe escape', () => {
    // Black knight h8 is attacked by Rh1 down the open h-file. Its only
    // escapes, g6 and f7, are covered by White's f5 and g6 pawns.
    const after = '4k2n/8/6P1/5P2/8/8/1K6/7R b - - 1 1';
    assert.deepEqual(trappedPieces(after, 'b'), [{ square: 'h8', type: 'n', value: 3 }]);
  });

  it('detectTrapped reports an opponent piece with no losing escape', () => {
    const fen = '4k2n/8/6P1/5P2/8/8/1K6/R7 w - - 0 1';
    const ctx = ctxOf(fen, 'a1h1', { afterPv: ['e8d7'] });
    assert.equal(ctx.move.san, 'Rh1');
    assert.deepEqual(detectTrapped(ctx), {
      own: [],
      opp: [{ square: 'h8', type: 'n', value: 3 }],
    });
    const quiet = ctxOf('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'e1e2', { afterPv: ['e8e7'] });
    assert.equal(detectTrapped(quiet), null);
  });

  it('detects an overloaded defender whose two wards are newly attacked', () => {
    // Bishop f8 is the sole defender of both the queen on e7 and rook on g7.
    // Qg5 attacks both for the first time.
    const fen = 'k4b2/4qpr1/8/8/8/8/3Q4/7K w - - 0 1';
    const ctx = ctxOf(fen, 'd2g5', { afterPv: ['a8b8'] });
    assert.equal(ctx.move.san, 'Qg5');
    const ol = detectOverloaded(ctx);
    assert.ok(ol && ol.opp.length);
    assert.equal(ol.opp[0].defender.square, 'f8');
    assert.ok(ol.opp[0].attacked.some((w) => w.square === 'e7'));
    assert.ok(ol.opp[0].attacked.some((w) => w.square === 'g7'));
  });

  it('does not report the same overload when the attacks already existed', () => {
    // Qg5 already attacks both wards before White's waiting king move, so
    // the move did not create the overload.
    const fen = 'k4b2/4qpr1/8/6Q1/8/8/8/7K w - - 0 1';
    const ctx = ctxOf(fen, 'h1g1', { afterPv: ['a8b8'] });
    assert.equal(ctx.move.san, 'Kg1');
    assert.equal(detectOverloaded(ctx), null);
  });

  it('detects removal of a defender after the defender is captured', () => {
    const fen = '4k3/r7/2n5/1B6/8/8/8/R3K3 w - - 0 1';
    const ctx = ctxOf(fen, 'b5c6', { afterPv: ['e8d8'] });
    const rd = detectRemovalOfDefender(ctx);
    assert.ok(rd);
    assert.equal(rd.captured.square, 'c6');
    assert.equal(rd.captured.type, 'n');
    assert.ok(rd.wards.some((w) => w.square === 'a7' && w.type === 'r'));
  });

  it('detects PV-validated deflection (check forces the defender away)', () => {
    const fen = '3q3k/3r4/8/8/8/8/8/2BRK3 w - - 0 1';
    const ctx = ctxOf(fen, 'c1b2', { afterPv: ['d8f6', 'd1d7'] });
    assert.equal(ctx.move.san, 'Bb2+');
    const d = detectDeflection(ctx);
    assert.ok(d);
    assert.equal(d.defender.square, 'd8');
    assert.equal(d.ward.square, 'd7');
    assert.equal(d.reply, 'Qf6');
    assert.equal(d.capture, 'Rxd7');
    assert.equal(d.forcedBy, 'check');
  });

  it('does not claim deflection when the PV has no follow-up capture', () => {
    const fen = '3q3k/3r4/8/8/8/8/8/2BRK3 w - - 0 1';
    const ctx = ctxOf(fen, 'c1b2', { afterPv: ['d8f6'] });
    assert.equal(detectDeflection(ctx), null);
  });

  it('detects a PV-validated decoy sacrifice', () => {
    const fen = '4k2r/8/8/3Q4/2B5/8/8/4K3 w - - 0 1';
    const ctx = ctxOf(fen, 'd5g8', { afterPv: ['h8g8', 'c4g8'], afterOpts: { win: 75 } });
    assert.equal(ctx.move.san, 'Qg8+');
    const d = detectDecoy(ctx);
    assert.ok(d);
    assert.equal(d.reply, 'Rxg8');
    assert.equal(d.followup, 'Bxg8');
    assert.equal(d.wins, 'r');
  });

  it('does not claim a decoy when the reply is not an accepted sacrifice', () => {
    const fen = '4k2r/8/8/3Q4/2B5/8/8/4K3 w - - 0 1';
    const ctx = ctxOf(fen, 'd5g8', { afterPv: ['e8d7'], afterOpts: { win: 70 } });
    assert.equal(detectDecoy(ctx), null);
  });

  it('detects zwischenzug (in-between check instead of recapture)', () => {
    const fen = '4k3/8/8/8/8/8/3p4/K2Q4 w - - 0 1';
    const ctx = buildContext(fen, moveFromUci(fen, 'd1h5'), pack(fen, { pv: ['d1h5'] }), pack('4k3/8/8/7Q/8/8/3p4/K7 b - - 0 1', { pv: [] }), {
      color: 'b', captured: 'p', to: 'd2', from: 'c3', san: 'cxd2',
    });
    assert.equal(ctx.move.san, 'Qh5+');
    const z = detectZwischenzug(ctx);
    assert.equal(z.by, 'mover');
    assert.equal(z.san, 'Qh5+');
  });

  it('detects opponent zwischenzug from the PV', () => {
    // After Qxe5 Black could recapture with dxe5, but instead plays Qh4+.
    const fen = '6k1/8/3p4/4p2q/8/8/4Q3/4K3 w - - 0 1';
    const ctx = ctxOf(fen, 'e2e5', { afterPv: ['h5h4', 'e1d1'] });
    assert.equal(ctx.move.san, 'Qxe5');
    assert.equal(replyInfo(ctx).san, 'Qh4+');
    const z = detectZwischenzug(ctx);
    assert.ok(z);
    assert.equal(z.by, 'opponent');
    assert.equal(z.san, 'Qh4+');
    assert.equal(z.skipped, 'e5');
  });

  it('does not call a PV reply a zwischenzug when it is not check', () => {
    // After Qxe5, ...Qxe5? no: a normal recapture dxe5 is not a zwischenzug.
    const fen = '6k1/8/3p4/4p2q/8/8/4Q3/4K3 w - - 0 1';
    const ctx = ctxOf(fen, 'e2e5', { afterPv: ['d6e5', 'e1f1'] });
    assert.equal(detectZwischenzug(ctx), null);
  });
});

describe('tactics — sacrifices, promotion, passed pawns, mate and draws', () => {
  it('recognises the Opera Game queen sacrifice', () => {
    const fen = '4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16';
    const afterFen = '1n2kb1r/p4ppp/4q3/4p1B1/4P3/8/PPP2PPP/2KR4 b k - 1 16';
    assert.equal(sanOf(fen, 'b3b8'), 'Qb8+');
    const ctx = buildContext(fen, moveFromUci(fen, 'b3b8'),
      pack(fen, { win: 100, mate: 3, text: '+M3', pv: ['b3b8'] }),
      pack(afterFen, { win: 100, mate: 2, text: '+M2', pv: ['d7b8', 'd1d8'] }));
    const s = detectSacrifice(ctx);
    assert.ok(s);
    assert.equal(s.sound, true);
    assert.equal(s.piece, 'q');
    assert.equal(s.square, 'b8');
    assert.equal(s.mate, 2);
    assert.equal(s.accepted, true);
    assert.equal(s.replySan, 'Nxb8');
    assert.equal(replyInfo(ctx).san, 'Nxb8');
  });

  it('marks unsound piece hangs as not sound', () => {
    const fen = '4k3/8/4p3/8/8/2N5/PPPP1PPP/4K3 w - - 0 1';
    const ctx = ctxOf(fen, 'c3d5', { afterPv: ['e6d5'], afterOpts: { win: 25 } });
    const s = detectSacrifice(ctx);
    assert.ok(s);
    assert.equal(s.sound, false);
    assert.equal(s.piece, 'n');
  });

  it('detects promotion, capture-promotion and promotion threats', () => {
    const fen = '7k/P7/8/8/8/8/8/7K w - - 0 1';
    const mt = ctxOf(fen, 'a7a8q', { afterPv: ['h8g7'], afterOpts: { win: 100 } });
    assert.equal(mt.move.san, 'a8=Q+');
    assert.equal(detectPromotion(mt).promoted, 'q');
    assert.equal(detectPromotion(mt).check, true);
    const capFen = '1n5k/P7/8/8/8/8/8/7K w - - 0 1';
    const cap = ctxOf(capFen, 'a7b8q', { afterPv: ['h8g7'], afterOpts: { win: 100 } });
    assert.equal(detectPromotion(cap).captured, 'n');
    const threatFen = '7k/8/P7/8/8/8/8/7K w - - 0 1';
    const threat = ctxOf(threatFen, 'a6a7', { afterPv: ['h8g8'], afterOpts: { win: 65 } });
    assert.equal(detectPromotion(threat).kind, 'promotion-threat');
    const quiet = ctxOf(START, 'e2e4', { afterPv: ['e7e5'] });
    assert.equal(detectPromotion(quiet), null);
  });

  it('detects passed pawn pushes and rejects blocked/unchallenged cases', () => {
    assert.equal(isPassedPawn(new Chess('7k/8/P7/8/8/8/8/7K w - - 0 1'), 'a6', 'w'), true);
    assert.equal(isPassedPawn(new Chess('7k/1p6/P7/8/8/8/8/7K w - - 0 1'), 'a6', 'w'), false);
    const fen = '7k/8/P7/8/8/8/8/7K w - - 0 1';
    const ctx = ctxOf(fen, 'a6a7', { afterPv: ['h8g8'], afterOpts: { win: 65 } });
    const pa = detectPassedPawn(ctx);
    assert.equal(pa.onSeventh, true);
    const blockedFen = '7k/1p6/P7/8/8/8/8/7K w - - 0 1';
    const ctx2 = ctxOf(blockedFen, 'a6a7', { afterPv: ['h8g8'] });
    // Once on a7 it IS passed (black pawn b7 is level, not ahead), so push works.
    assert.ok(detectPassedPawn(ctx2));
    const noPushFen = '7k/1p6/8/P7/8/8/8/7K w - - 0 1';
    const ctx3 = ctxOf(noPushFen, 'a5a6', { afterPv: ['h8g8'] });
    assert.equal(detectPassedPawn(ctx3), null);
  });

  it('detects checkmate, allowed mate, missed mate and stalemate', () => {
    const mateFen = '7k/8/5KQ1/8/8/8/8/8 w - - 0 1';
    const mctx = ctxOf(mateFen, 'g6g7', { afterPv: [], afterOpts: { win: 100, mate: 1, pv: [] } });
    assert.equal(mctx.move.san, 'Qg7#');
    assert.deepEqual(detectMate(mctx), { kind: 'mate', in: 1, checkmateNow: true });

    const missCtx = ctxOf(mateFen, 'g6h6', {
      afterPv: ['h8g8'], afterOpts: { win: 85, pv: ['h8g8'] },
      beforeOpts: { win: 100, mate: 1, text: '+M1', pv: ['g6g7'] },
    });
    const missed = detectMate(missCtx);
    assert.equal(missed.kind, 'missed-mate');
    assert.equal(missed.bestSan, 'Qg7#');

    const allowFen = '7k/8/3b4/8/8/8/5qPP/7K w - - 0 1';
    const allowMove = moveFromUci(allowFen, 'h2h3');
    assert.ok(allowMove);
    const allowCtx = buildContext(allowFen, allowMove, pack(allowFen, { win: 25, pv: ['h2h3'] }),
      pack(allowMove.after, { win: 0, mate: -1, text: '-M1', pv: ['f2f1'] }));
    const allowed = detectMate(allowCtx);
    assert.equal(allowed.kind, 'allows-mate');
    assert.equal(allowed.in, 1);
    assert.equal(allowed.replySan, 'Qf1#');

    const staleFen = 'k7/8/2K5/1Q6/8/8/8/8 w - - 0 1';
    const stale = ctxOf(staleFen, 'b5b6', { afterPv: [] });
    assert.equal(stale.move.san, 'Qb6');
    assert.deepEqual(detectStalemate(stale), { kind: 'stalemate' });
  });

  it('detects perpetual check only with drawish eval and repeated checks in PV', () => {
    const fen = '7k/8/8/3Q4/8/8/8/K7 w - - 0 1';
    const move = moveFromUci(fen, 'd5e5');
    assert.ok(move);
    const before = pack(fen, { win: 35, pv: ['d5e5'] });
    const afterFen = '7k/8/8/4Q3/8/8/8/K7 b - - 0 1';
    const after = pack(afterFen, { win: 50, pv: ['h8g8', 'e5e8', 'g8h7', 'e8h5'] });
    const ctx = buildContext(fen, move, before, after);
    assert.equal(ctx.afterPv.length, 4);
    const perp = detectPerpetual(ctx);
    assert.equal(perp.by, 'mover');
    assert.equal(perp.checks, 2);
    // Different eval (clearly winning) must not be called a perpetual.
    const notDraw = { ...after, win: 72, text: '+1.8' };
    assert.equal(detectPerpetual(buildContext(fen, move, before, notDraw)), null);
  });
});
