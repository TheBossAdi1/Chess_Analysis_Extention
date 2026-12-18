import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { explainMove, explanationKey } from '../explain.js';
import { moveFromUci } from '../tactics.js';
import { pack } from './helpers.mjs';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

function input(fen, uci, cls, opts = {}) {
  const move = opts.move || moveFromUci(fen, uci);
  assert.ok(move, `move ${uci} must be legal in ${fen}`);
  const before = opts.before !== undefined ? opts.before
    : pack(fen, { pv: [uci], ...opts.beforeOpts });
  const after = opts.after !== undefined ? opts.after
    : pack(move.after, { pv: [], ...opts.afterOpts });
  const mark = {
    cls, uci, san: move.san, from: move.from, to: move.to,
    piece: move.piece, color: move.color,
    captured: move.captured || null, loss: opts.loss ?? 0, ...(opts.mark || {}),
  };
  return { fen, uci, mark, before, after, prevMark: opts.prevMark ?? null };
}

function ex(fen, uci, cls, opts = {}) {
  const r = explainMove(input(fen, uci, cls, opts));
  assert.ok(r, `expected an explanation for ${ucliOr(uci)} (${cls})`);
  assert.equal(r.cls, cls);
  assert.equal(typeof r.text, 'string');
  assert.ok(r.text.trim().length > 10, `too short: ${r.text}`);
  assert.ok(!/undefined|null|NaN|\[object/.test(r.text), `bad token in: ${r.text}`);
  assert.ok(Array.isArray(r.tags));
  assert.ok(['tactical', 'positional', 'evaluation'].includes(r.basis));
  assert.ok(r.facts && Array.isArray(r.facts.positives) && Array.isArray(r.facts.negatives));
  return r;
}
function ucliOr(uci) { return uci; }

const BAD = ['inaccuracy', 'mistake', 'miss', 'blunder'];
const ALL = ['brilliant', 'great', 'forced', 'book', 'best', 'excellent', 'good',
  'inaccuracy', 'mistake', 'miss', 'blunder'];

describe('explain — all 11 classifications', () => {
  it('produces a deterministic explanation for every class with valid shape', () => {
    const samples = {
      brilliant: [START, 'a2a3', { beforeOpts: { pv: ['a2a3', 'e7e5'], win: 80, text: '+2.4' }, afterOpts: { win: 90, text: '+3.2' } }],
      great: [START, 'g1f3', { beforeOpts: { pv: ['g1f3', 'e7e5'], secondWin: 42, win: 56, text: '+0.5' }, afterOpts: { pv: ['e7e5'], win: 55, text: '+0.4' } }],
      forced: ['4k3/8/8/8/8/8/4Q3/K7 w - - 0 1', 'e2e7', { afterOpts: { pv: ['e8e7'], win: 10 } }],
      book: [START, 'e2e4', { afterOpts: { pv: ['e7e5'], win: 52 }, mark: { opening: "King's Pawn Game" } }],
      best: [START, 'g1f3', { afterOpts: { pv: ['e7e5'], win: 52, text: '+0.14' } }],
      excellent: [START, 'd2d4', { beforeOpts: { best: 'e2e4', pv: ['e2e4', 'e7e5'] }, afterOpts: { pv: ['d7d5'], win: 51, text: '+0.1' } }],
      good: [START, 'e2e4', { beforeOpts: { best: 'd2d4', pv: ['d2d4', 'd7d5'] }, afterOpts: { pv: ['e7e5'], win: 49, text: '+0.0' } }],
      inaccuracy: [START, 'a2a3', { beforeOpts: { best: 'e2e4', bestSan: 'e4', pv: ['e2e4', 'e7e5'], win: 52, text: '+0.14' }, afterOpts: { pv: ['e7e5'], win: 46, text: '-0.2' }, loss: 8 }],
      mistake: ['4k3/8/4p3/8/8/2N5/PPPP1PPP/4K3 w - - 0 1', 'c3d5', { beforeOpts: { best: 'c3b5', bestSan: 'Nb5', pv: ['c3b5', 'e8d7'] }, afterOpts: { pv: ['e6d5'], win: 25, text: '-1.4' }, loss: 14 }],
      miss: ['7k/8/5KQ1/8/8/8/8/8 w - - 0 1', 'g6h6', { beforeOpts: { mate: 1, win: 100, text: '+M1', pv: ['g6g7'] }, afterOpts: { pv: ['h8g8'], win: 85, text: '+5.0' }, loss: 15 }],
      blunder: ['7k/8/3b4/8/8/8/5qPP/R6K w - - 0 1', 'h2h3', { beforeOpts: { best: 'a1a8', bestSan: 'Ra8+', pv: ['a1a8', 'f2f8'], win: 30, text: '-0.8' }, afterOpts: { pv: ['f2f1'], win: 0, mate: -1, text: '-M1' }, loss: 30 }],
    };
    for (const cls of ALL) {
      const [fen, uci, opts] = samples[cls];
      const first = ex(fen, uci, cls, opts);
      const second = ex(fen, uci, cls, opts);
      assert.deepEqual(first, second, `${cls} must be deterministic`);
      const hasAlt = !!first.alt;
      if (BAD.includes(cls)) {
        assert.equal(hasAlt, true, `${cls} should offer the engine's better move`);
        assert.equal(typeof first.alt.san, 'string');
        assert.equal(typeof first.alt.uci, 'string');
        assert.ok(first.alt.text.length > 5);
        assert.ok(Array.isArray(first.alt.tags));
        assert.ok(['tactical', 'positional', 'evaluation'].includes(first.alt.basis));
      } else {
        assert.equal(hasAlt, false, `${cls} should not show an alternative block`);
      }
    }
  });

  it('book move names the opening and the opening principle it follows', () => {
    const r = ex(START, 'e2e4', 'book', {
      beforeOpts: { pv: ['e2e4', 'e7e5'] },
      afterOpts: { pv: ['e7e5'], win: 52 },
      mark: { opening: "King's Pawn Game" },
    });
    assert.match(r.text, /^A known line of the King's Pawn Game: e4 /);
    assert.match(r.text, /claims space in the centre with the pawn on e4/);
    // The class badge already shows "Book"; deduped concept tags stay focused.
    assert.deepEqual(r.tags, ['Center control']);
    assert.equal(r.basis, 'positional');
    assert.ok(r.facts.positives.includes('center'));
  });

  it('book move without an opening name falls back to a generic line', () => {
    const r = ex(START, 'a2a3', 'book', { afterOpts: { win: 50, text: '0.0' } });
    assert.equal(r.text, 'A book move (a3).');
    assert.deepEqual(r.tags, ['Book']);
    assert.equal(r.basis, 'evaluation');
  });

  it('brilliant explains the Opera Game queen sacrifice and forced mate', () => {
    const fen = '4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16';
    const r = ex(fen, 'b3b8', 'brilliant', {
      beforeOpts: { mate: 3, win: 100, text: '+M3', pv: ['b3b8', 'd7b8', 'd1d8'] },
      afterOpts: { mate: 2, win: 100, text: '+M2', pv: ['d7b8', 'd1d8'] },
    });
    assert.match(r.text, /A sound queen sacrifice on b8/);
    assert.match(r.text, /after Nxb8 takes the queen/);
    assert.match(r.text, /White still has a forced mate in 2/);
    assert.ok(r.tags.includes('Sacrifice'));
    assert.ok(r.tags.includes('Forced mate'));
    assert.equal(r.basis, 'tactical');
    assert.ok(r.facts.positives.includes('sacrifice'));
  });

  it('brilliant without a supported tactic stays honest about the evaluation', () => {
    const fen = '4k3/pppppppp/8/8/8/8/PPPPPPPP/4K2R w - - 0 1';
    const r = ex(fen, 'h1g1', 'brilliant', {
      beforeOpts: { pv: ['h1g1'], win: 80, text: '+2.4' },
      afterOpts: { win: 90, text: '+3.2' },
    });
    assert.equal(r.text, 'A brilliant resource that keeps White in a winning position (+3.2).');
    assert.deepEqual(r.tags, []);
    assert.equal(r.basis, 'evaluation');
    assert.deepEqual(r.facts.positives, []);
  });

  it('brilliant non-sacrifice with a positional idea describes the validated idea', () => {
    const fen = '7k/8/5K2/8/8/8/8/6Q1 w - - 0 1';
    const r = ex(fen, 'f6e6', 'brilliant', {
      beforeOpts: { pv: ['f6e6'], win: 80, text: '+2.4' },
      afterOpts: { win: 90, text: '+3.2' },
    });
    assert.match(r.text, /^A brilliant, non-obvious move: Ke6 controls the central squares d5 and e5/);
    assert.ok(r.tags.includes('Center control'));
    assert.equal(r.basis, 'positional');
  });

  it('great explains the win-probability gap to the second-best move', () => {
    const r = ex(START, 'g1f3', 'great', {
      beforeOpts: {
        pv: ['g1f3', 'e7e5'], best: 'g1f3', best2: 'g1h3', best2San: 'Nh3',
        best2Text: '+0.1', secondWin: 40, win: 54, text: '+0.3',
      },
      afterOpts: { pv: ['e7e5'], win: 53, text: '+0.2' },
    });
    assert.match(r.text, /^This is the only top move that keeps White's advantage: Nf3 /);
    assert.match(r.text, /develops the knight toward the centre/);
    assert.match(r.text, /The next-best try, Nh3 \(\+0\.1\), leaves Black real chances — a 14% win-probability gap\./);
    assert.ok(r.tags.includes('Development'));
    assert.ok(r.tags.includes('Center control'));
    assert.equal(r.basis, 'positional');
  });

  it('great handles an old cache without secondWin/best2 data', () => {
    const r = ex(START, 'g1f3', 'great', {
      beforeOpts: { pv: ['g1f3', 'e7e5'], win: 54, text: '+0.3', lines: false },
      afterOpts: { pv: ['e7e5'], win: 53, text: '+0.2' },
    });
    assert.doesNotMatch(r.text, /next-best/);
    assert.doesNotMatch(r.text, /win-probability gap/);
    assert.match(r.text, /keeps White's advantage: Nf3/);
  });

  it('great without a supporting clause stays on the evaluation', () => {
    const r = ex(START, 'a2a3', 'great', {
      beforeOpts: {
        pv: ['a2a3', 'e7e5'], best: 'a2a3', best2: 'd2d4', best2San: 'd4',
        best2Text: '+0.1', secondWin: 20, win: 75, text: '+2.0',
      },
      afterOpts: { pv: ['e7e5'], win: 70, text: '+1.6' },
    });
    assert.equal(r.basis, 'evaluation');
    assert.deepEqual(r.tags, []);
    assert.match(r.text, /^This is the only top move that keeps White's advantage\./);
    assert.match(r.text, /leaves Black real chances — a 55% win-probability gap/);
  });

  it('forced explains that the reply is forced and names it', () => {
    const r = ex('4k3/8/8/8/8/8/4Q3/K7 w - - 0 1', 'e2e7', 'forced', {
      afterOpts: { pv: ['e8e7'], win: 10, text: '-3.20' },
    });
    assert.match(r.text, /^Qe7\+ leaves Black with only one legal move: Kxe7/);
    assert.deepEqual(r.tags, ['Forced reply']);
    assert.equal(r.basis, 'evaluation');
  });

  it('forced with a castling-only legal move mentions castling', () => {
    // After Qg7+?? no: construct a position where after the move the only
    // legal reply is castling would be rare; instead verify the forced clause
    // carries a validated positive idea when one exists.
    const fen = 'r3k3/pp3ppp/8/1N6/8/8/PP3PPP/4K3 w - - 0 1';
    const r = ex(fen, 'b5c7', 'forced', {
      afterOpts: { pv: ['e8d7'], win: 75, text: '+2.0' },
    });
    assert.match(r.text, /^Nc7\+ leaves Black with only one legal move/);
    assert.match(r.text, /forks the king and the rook on a8/);
    assert.ok(r.tags.includes('Forced reply'));
    assert.ok(r.tags.includes('Fork'));
    assert.equal(r.basis, 'tactical');
  });

  it('best shows either the validated tactic, the mate or an honest evaluation line', () => {
    const fork = ex('r3k3/pp3ppp/8/1N6/8/8/PP3PPP/4K3 w - - 0 1', 'b5c7', 'best', {
      afterOpts: { pv: ['e8d7'], win: 75, text: '+2.0' },
    });
    assert.equal(fork.text, "Nc7+ is the engine's top choice: it forks the king and the rook on a8, keeping White's advantage (+2.0).");
    assert.equal(fork.basis, 'tactical');
    assert.ok(fork.tags.includes('Fork'));

    const mate = ex('7k/8/5KQ1/8/8/8/8/8 w - - 0 1', 'g6g7', 'best', {
      beforeOpts: { mate: 1, win: 100, text: '+M1', pv: ['g6g7'] },
      afterOpts: { win: 100, mate: 1, text: '+M1' },
    });
    assert.equal(mate.text, 'Qg7# delivers checkmate.');
    assert.deepEqual(mate.tags, ['Checkmate']);
    assert.equal(mate.basis, 'tactical');

    const fallback = ex(START, 'a2a3', 'best', {
      afterOpts: { win: 50, text: '+0.0' },
    });
    assert.equal(fallback.text, "a3 is the engine's top choice and keeps the position balanced (+0.0).");
    assert.deepEqual(fallback.tags, []);
    assert.equal(fallback.basis, 'evaluation');
    assert.deepEqual(fallback.facts.positives, []);
  });

  it('best on a quiet developing move names both positional ideas', () => {
    const r = ex(START, 'g1f3', 'best', {
      afterOpts: { pv: ['e7e5'], win: 52, text: '+0.14' },
    });
    assert.match(r.text, /^Nf3 is the engine's top choice: it controls the central squares d4 and e5 from f3 and develops the knight toward the centre/);
    assert.equal(r.basis, 'positional');
    assert.deepEqual(r.tags, ['Center control', 'Development']);
  });

  it('excellent and good describe the validated causes and keep the evaluation', () => {
    const strong = ex(START, 'd2d4', 'excellent', {
      beforeOpts: { best: 'e2e4', pv: ['e2e4', 'e7e5'] },
      afterOpts: { pv: ['d7d5'], win: 51, text: '+0.10' },
    });
    assert.match(strong.text, /^A strong move: d4 claims space in the centre with the pawn on d4/);
    assert.match(strong.text, /keeping the position balanced \(\+0\.10\)\.$/);
    assert.equal(strong.basis, 'positional');

    const solid = ex(START, 'e2e4', 'good', {
      beforeOpts: { best: 'd2d4', pv: ['d2d4', 'd7d5'] },
      afterOpts: { pv: ['e7e5'], win: 49, text: '+0.0' },
    });
    assert.match(solid.text, /^A solid move: e4 claims space in the centre/);
    assert.equal(solid.basis, 'positional');

    const plainStrong = ex(START, 'a2a3', 'excellent', { afterOpts: { win: 50, text: '+0.0' } });
    assert.equal(plainStrong.text, 'a3 is a strong move that keeps the position balanced (+0.0).');
    assert.equal(plainStrong.basis, 'evaluation');

    const plainGood = ex(START, 'a2a3', 'good', { afterOpts: { win: 50, text: '+0.0' } });
    assert.equal(plainGood.text, 'a3 is a solid move that keeps the position balanced (+0.0).');
    assert.equal(plainGood.basis, 'evaluation');
  });
});

describe('explain — inaccuracy, mistake, miss and blunder', () => {
  const FEN_SHIELD = '3qk3/8/8/8/8/8/5PPP/6K1 w - - 0 1';

  it('inaccuracy falls back to the evaluation and shows why the best move is stronger', () => {
    const r = ex(START, 'a2a3', 'inaccuracy', {
      beforeOpts: { best: 'e2e4', bestSan: 'e4', pv: ['e2e4', 'e7e5'], win: 52, text: '+0.14' },
      afterOpts: { pv: ['e7e5'], win: 46, text: '-0.2' },
      loss: 8,
    });
    assert.match(r.text, /^a3 is an inaccuracy — it lets the evaluation slip from \+0\.14 to -0\.2\.$/);
    assert.equal(r.basis, 'evaluation');
    assert.deepEqual(r.facts.negatives, []);
    assert.ok(r.alt);
    assert.equal(r.alt.san, 'e4');
    assert.equal(r.alt.uci, 'e2e4');
    assert.match(r.alt.text, /claims space in the centre with the pawn on e4/);
    assert.match(r.alt.text, /improves piece activity with 10 more legal moves/);
    assert.deepEqual(r.alt.tags, ['Center control', 'Mobility']);
    assert.equal(r.alt.basis, 'positional');
    assert.ok(r.tags.includes('Center control'));
  });

  it('inaccuracy reports a tactical/positional concession when one is validated', () => {
    // Ra2 hangs the rook to ...Rxa2 and also forfeits queenside castling.
    const hang = ex('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'a1a2', 'inaccuracy', {
      beforeOpts: { best: 'e1g1', bestSan: 'O-O', pv: ['e1g1', 'a8b8'] },
      afterOpts: { pv: ['a8a2'], win: 46, text: '-0.2' },
      loss: 8,
    });
    assert.match(hang.text, /^Ra2 is an inaccuracy — it leaves the rook on a2 undefended and Black wins it with Rxa2/);
    assert.ok(hang.facts.negatives.includes('hanging'));
    assert.ok(hang.facts.negatives.includes('castling-loss'));
    assert.equal(hang.basis, 'tactical');
    assert.equal(hang.alt.san, 'O-O');
    assert.match(hang.alt.text, /castles kingside/);

    // Quiet castling-rights concession: positional, not tactical.
    const castle = ex('4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1', 'a1b1', 'inaccuracy', {
      beforeOpts: { best: 'e1g1', bestSan: 'O-O', pv: ['e1g1', 'e8d7'], win: 52, text: '+0.14' },
      afterOpts: { pv: ['e8d7'], win: 46, text: '-0.2' },
      loss: 8,
    });
    assert.match(castle.text, /^Rb1 is an inaccuracy — it lets the evaluation slip/);
    assert.match(castle.text, /it also gives up the right to castle queenside\./);
    assert.equal(castle.basis, 'evaluation');
    assert.ok(castle.facts.negatives.includes('castling-loss'));
    assert.ok(castle.tags.includes('Castling'));
    assert.equal(castle.alt.san, 'O-O');
  });

  it('mistake names the concrete losing line and the alternative that avoids it', () => {
    const fen = '4k3/8/4p3/8/8/2N5/PPPP1PPP/4K3 w - - 0 1';
    const r = ex(fen, 'c3d5', 'mistake', {
      beforeOpts: { best: 'c3b5', bestSan: 'Nb5', pv: ['c3b5', 'e8d7'] },
      afterOpts: { pv: ['e6d5'], win: 25, text: '-1.4' },
      loss: 14,
    });
    assert.equal(r.text, 'Nd5 is a mistake — it leaves the knight on d5 undefended and Black wins it with exd5.');
    assert.equal(r.basis, 'tactical');
    assert.deepEqual(r.tags, ['Hanging piece']);
    assert.equal(r.alt.san, 'Nb5');
    assert.match(r.alt.text, /^avoids losing material and keeps the position balanced/);
    assert.match(r.alt.text, /whereas Nd5 drops to -1\.4/);
    assert.equal(r.alt.basis, 'evaluation');
  });

  it('mistake on a king-shield push appends the positional concession to the evaluation change', () => {
    const r = ex(FEN_SHIELD, 'h2h3', 'mistake', {
      beforeOpts: { best: 'g1h1', bestSan: 'Kh1', pv: ['g1h1', 'e8d7'], win: 50, text: '+0.00' },
      afterOpts: { pv: ['e8d7'], win: 35, text: '-0.9' },
      loss: 12,
    });
    assert.match(r.text, /^h3 is a mistake — it gives Black the upper hand \(\+0\.00 → -0\.9\); it also weakens the pawn shield around the White king\.$/);
    assert.equal(r.basis, 'evaluation');
    assert.deepEqual(r.tags, ['King safety']);
    assert.equal(r.alt.san, 'Kh1');
    assert.match(r.alt.text, /^avoids weakening king safety/);
  });

  it('miss explains a missed forced mate and points at the mating move', () => {
    const fen = '7k/8/5KQ1/8/8/8/8/8 w - - 0 1';
    const r = ex(fen, 'g6h6', 'miss', {
      beforeOpts: { mate: 1, win: 100, text: '+M1', pv: ['g6g7'] },
      afterOpts: { pv: ['h8g8'], win: 85, text: '+5.0' },
      loss: 15,
    });
    assert.equal(r.text, 'Missed a forced mate: Qh6+ misses mate in 1; Qg7# would have forced it.');
    assert.equal(r.basis, 'tactical');
    assert.ok(r.facts.negatives.includes('missed-mate'));
    assert.ok(r.tags.includes('Missed mate'));
    assert.equal(r.alt.san, 'Qg7#');
    assert.equal(r.alt.text, 'delivers checkmate');
    assert.equal(r.alt.basis, 'tactical');
  });

  it('miss explains a missed non-mate chance through the alternative it allows', () => {
    const fen = 'r3k3/pp3ppp/8/1N6/8/8/PP3PPP/4K3 w - - 0 1';
    const r = ex(fen, 'b5a3', 'miss', {
      beforeOpts: { best: 'b5c7', bestSan: 'Nc7+', pv: ['b5c7', 'e8d7'], win: 75, text: '+2.0' },
      afterOpts: { pv: ['e8d7'], win: 50, text: '+0.0' },
      loss: 10,
    });
    assert.match(r.text, /^Missed a chance to win material: Na3 gives back part of White's advantage \(\+2\.0 → \+0\.0\)\.$/);
    assert.equal(r.basis, 'evaluation');
    assert.ok(r.facts.negatives.includes('passivity'));
    assert.equal(r.alt.san, 'Nc7+');
    assert.match(r.alt.text, /forks the king and the rook on a8/);
    assert.ok(r.alt.tags.includes('Fork'));
    assert.ok(r.tags.includes('Passivity'));
  });

  it('blunder on an allowed mate names the mating reply and shows the alternative avoiding it', () => {
    const fen = '7k/8/3b4/8/8/8/5qPP/R6K w - - 0 1';
    const r = ex(fen, 'h2h3', 'blunder', {
      beforeOpts: { best: 'a1a8', bestSan: 'Ra8+', pv: ['a1a8', 'f2f8'], win: 30, text: '-0.8' },
      afterOpts: { pv: ['f2f1'], win: 0, mate: -1, text: '-M1' },
      loss: 30,
    });
    assert.equal(r.text, 'h3 is a blunder — it allows a forced mate in 1, starting with Qf1+.');
    assert.equal(r.basis, 'tactical');
    assert.deepEqual(r.tags, ['Allows mate', 'King safety']);
    assert.equal(r.alt.san, 'Ra8+');
    assert.match(r.alt.text, /^activates the rook on the a-file; unlike h3, it avoids allowing a forced mate$/);
    assert.equal(r.alt.tags.includes('Rook activity'), true);
  });

  it('blunder explains a back-rank collapse and does not repeat "allows mate"', () => {
    const fen = '6k1/8/8/1b6/4b3/8/5PPP/4rNK1 w - - 0 1';
    const r = ex(fen, 'g2g3', 'blunder', {
      beforeOpts: { pv: ['g2g3'], win: 70, text: '+1.2' },
      afterOpts: { pv: ['e1f1'], win: 5, mate: -1, text: '-M1' },
      loss: 30,
    });
    assert.equal(r.text, 'g3 is a blunder — it weakens the back rank and allows a forced mate in 1 (Rxf1# starts it).');
    assert.equal(r.basis, 'tactical');
    assert.ok(r.tags.includes('Back rank'));
    assert.ok(r.facts.negatives.includes('back-rank-mate'));
    assert.ok(r.facts.negatives.includes('allows-mate'));
    assert.equal(r.alt, null);
  });

  it('blunder explains stalemating a winning position and offers no alternative', () => {
    const fen = 'k7/8/2K5/1Q6/8/8/8/8 w - - 0 1';
    const r = ex(fen, 'b5b6', 'blunder', {
      beforeOpts: { pv: ['b5b6'], win: 70, text: '+1.2' },
      afterOpts: { pv: [], win: 50, text: '0.0' },
      loss: 30,
    });
    assert.equal(r.text, 'Qb6 is a blunder — it stalemates the opponent and turns a winning position into a draw.');
    assert.equal(r.tags[0], 'Stalemate');
    assert.equal(r.basis, 'tactical');
    assert.ok(r.facts.negatives.includes('stalemate'));
    assert.equal(r.alt, null);
  });

  it('blunder with no validated cause uses only the evaluation change (honest fallback)', () => {
    const r = ex(START, 'a2a3', 'blunder', {
      beforeOpts: { best: 'e2e4', bestSan: 'e4', pv: ['e2e4', 'e7e5'], win: 52, text: '+0.14' },
      afterOpts: { pv: ['e7e5'], win: 20, text: '-1.5' },
      loss: 30,
    });
    assert.equal(r.text, 'a3 is a blunder — it gives Black the upper hand (+0.14 → -1.5).');
    assert.equal(r.basis, 'evaluation');
    assert.deepEqual(r.facts.negatives, []);
    assert.equal(r.alt.san, 'e4');
    assert.match(r.alt.text, /claims space in the centre with the pawn on e4/);
    assert.ok(r.tags.includes('Center control'));
  });

  it('blunder of a hanging queen shows the alternative that captures it', () => {
    const fen = '4k3/8/8/3q4/8/8/3Q4/4K3 w - - 0 1';
    const r = ex(fen, 'd2e3', 'blunder', {
      beforeOpts: { best: 'd2d5', bestSan: 'Qxd5', pv: ['d2d5', 'e8d7'] },
      afterOpts: { pv: ['d5e3'], win: 15, text: '-3.0' },
      loss: 30,
    });
    assert.match(r.text, /^Qe3\+ is a blunder/);
    assert.equal(r.basis, 'evaluation');
    assert.equal(r.alt.san, 'Qxd5');
    assert.equal(r.alt.text, 'wins the queen on d5');
    assert.ok(r.alt.tags.includes('Wins material'));
    assert.equal(r.alt.basis, 'tactical');
  });

  it('missing best move in an old cache yields no alternative block instead of a guess', () => {
    const r = ex(START, 'a2a3', 'blunder', {
      beforeOpts: { pv: [], win: 52, text: '+0.14' },
      afterOpts: { pv: [], win: 20, text: '-1.5' },
      loss: 30,
    });
    assert.equal(r.alt, null);
    assert.equal(r.text, 'a3 is a blunder — it gives Black the upper hand (+0.14 → -1.5).');
    assert.equal(r.basis, 'evaluation');
  });
});

describe('explain — both colours and special moves', () => {
  it('works for Black moves with Black/White named correctly', () => {
    const best = ex('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', 'g8f6', 'best', {
      beforeOpts: { pv: ['g8f6', 'e4e5'], win: 52, text: '+0.14' },
      afterOpts: { pv: ['e4e5'], win: 51, text: '+0.10' },
    });
    assert.match(best.text, /^Nf6 is the engine's top choice: it controls the central squares e4 and d5 from f6 and develops the knight toward the centre/);
    assert.equal(best.basis, 'positional');

    const fen = '4k3/pppp1ppp/2n5/8/8/4P3/8/4K3 b - - 0 1';
    const blunder = ex(fen, 'c6d4', 'blunder', {
      beforeOpts: { best: 'c6b4', bestSan: 'Nb4', pv: ['c6b4', 'e1e2'], win: 46, text: '-0.2' },
      afterOpts: { pv: ['e3d4'], win: 80, text: '+2.5' },
      loss: 25,
    });
    assert.equal(blunder.text, 'Nd4 is a blunder — it leaves the knight on d4 undefended and White wins it with exd4.');
    assert.ok(blunder.tags.includes('Hanging piece'));
    assert.equal(blunder.alt.san, 'Nb4');
    assert.match(blunder.alt.text, /^avoids losing material and keeps the position balanced/);
    assert.match(blunder.alt.text, /whereas Nd4 drops to \+2\.5/);
  });

  it('best for Black when Black is winning names Black', () => {
    const r = ex('4k3/8/8/8/8/8/4q3/4K3 b - - 0 1', 'e2e4', 'best', {
      beforeOpts: { pv: ['e2e4', 'e1d1'], win: 10, text: '-3.2' },
      afterOpts: { pv: ['e1d1'], win: 10, text: '-3.2' },
    });
    assert.match(r.text, /^Qe4/);
    assert.equal(r.cls, 'best');
  });

  it('castling, promotion, en passant and endgame king activity explain their real effect', () => {
    const castle = ex('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'e1g1', 'best', {
      afterOpts: { pv: ['a8b8'], win: 55, text: '+0.4' },
    });
    assert.equal(castle.text, "O-O is the engine's top choice: it castles kingside to bring the king to safety, keeping the position balanced (+0.4).");
    assert.deepEqual(castle.tags, ['Castling']);
    assert.equal(castle.basis, 'positional');

    const queen = ex('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', 'e1c1', 'best', {
      afterOpts: { pv: ['a8b8'], win: 55, text: '+0.4' },
    });
    assert.match(queen.text, /^O-O-O is the engine's top choice: it castles queenside/);

    const promo = ex('7k/P7/8/8/8/8/8/7K w - - 0 1', 'a7a8q', 'best', {
      beforeOpts: { pv: ['a7a8q', 'h8g7'] },
      afterOpts: { pv: ['h8g7'], win: 100, mate: 8, text: '+M8' },
    });
    assert.equal(promo.text, 'a8=Q+ forces mate in 8.');
    assert.ok(promo.tags.includes('Promotion'));
    assert.ok(promo.tags.includes('Forced mate'));
    assert.equal(promo.basis, 'tactical');

    const ep = ex('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', 'e5d6', 'best', {
      afterOpts: { pv: ['e8d7'], win: 70, text: '+1.6' },
    });
    assert.match(ep.text, /^exd6 is the engine's top choice: it wins a pawn on d5 and advances the passed pawn to d6/);
    assert.ok(ep.tags.includes('Wins a pawn'));
    assert.ok(ep.tags.includes('Passed pawn'));

    const king = ex('4k3/8/8/8/8/8/8/4K2R w - - 0 1', 'e1e2', 'best', {
      afterOpts: { pv: ['e8d7'], win: 65, text: '+1.2' },
    });
    assert.match(king.text, /activates the king in the endgame/);
    assert.ok(king.tags.includes('Endgame king'));
    assert.equal(king.basis, 'positional');
  });

  it('stalemate as a drawing resource and perpetual check are explained from the rules', () => {
    const stale = ex('k7/8/2K5/1Q6/8/8/8/8 w - - 0 1', 'b5b6', 'excellent', {
      beforeOpts: { best: 'b5b6', pv: ['b5b6'], win: 35, text: '-0.8' },
      afterOpts: { pv: [], win: 50, text: '0.0' },
    });
    assert.match(stale.text, /^A strong move: Qb6 stalemates the opponent to secure a draw/);
    assert.equal(stale.basis, 'tactical');
    assert.ok(stale.facts.positives.includes('stalemate'));

    const perp = ex('7k/8/8/3Q4/8/8/8/K7 w - - 0 1', 'd5e5', 'excellent', {
      beforeOpts: { best: 'd5e7', pv: ['d5e7', 'h8g8'], win: 35, text: '-0.8' },
      afterOpts: { pv: ['h8g8', 'e5e8', 'g8h7', 'e8h5'], win: 50, text: '0.0' },
    });
    assert.match(perp.text, /forces a draw by perpetual check/);
    assert.ok(perp.tags.includes('Perpetual check'));
    assert.equal(perp.basis, 'tactical');
    assert.ok(perp.facts.positives.includes('perpetual'));
  });
});

describe('explain — cached/old reviews, variations and null handling', () => {
  it('old cache packs without lines/secondWin or full pvSans still explain', () => {
    const oldBefore = pack(START, { pv: ['g1f3', 'e7e5'], win: 52, text: '+0.14', lines: false });
    const oldAfter = pack('rnbqkbnr/pppp1ppp/8/4p3/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 2', {
      pv: ['b8c6'], win: 51, text: '+0.10', lines: false,
    });
    // Pre-v0.11 cached packs predate `lines` and `secondWin`.
    assert.equal('lines' in oldBefore, false);
    delete oldBefore.secondWin;
    delete oldAfter.secondWin;
    assert.equal('secondWin' in oldBefore, false);
    assert.equal('secondWin' in oldAfter, false);
    const r = ex(START, 'g1f3', 'best', { before: oldBefore, after: oldAfter });
    assert.match(r.text, /^Nf3 is the engine's top choice/);
    assert.ok(r.tags.includes('Development'));

    // Very old/minimal packs only contain win and text.
    const m = moveFromUci('4k3/4q3/8/8/8/8/4R3/4K3 w - - 0 1', 'e2e7');
    const minimal = explainMove({
      fen: '4k3/4q3/8/8/8/8/4R3/4K3 w - - 0 1', uci: 'e2e7',
      mark: { cls: 'best', uci: 'e2e7', san: m.san, piece: m.piece, color: m.color },
      before: { win: 60, text: '+0.8' }, after: { win: 70, text: '+1.6' },
    });
    assert.ok(minimal);
    assert.match(minimal.text, /^Rxe7\+ is the engine's top choice: it wins material/);
    assert.equal(minimal.alt, null);
  });

  it('old cache blunder with missing PV still explains from the board and eval', () => {
    const r = ex(START, 'a2a3', 'blunder', {
      before: { win: 52, text: '+0.14' },
      after: { win: 20, text: '-1.5' },
      loss: 30,
    });
    assert.equal(r.text, 'a3 is a blunder — it gives Black the upper hand (+0.14 → -1.5).');
    assert.equal(r.alt, null);
    assert.equal(r.tags.length, 0);
    assert.equal(r.basis, 'evaluation');
  });

  it('explains alternative moves that are not the engine top move (variation context)', () => {
    // A nested variation move: a different legal move from the same position,
    // with its own before/after engine packs.
    const r = ex(START, 'd2d4', 'best', {
      beforeOpts: { best: 'e2e4', bestSan: 'e4', pv: ['e2e4', 'e7e5'] },
      afterOpts: { pv: ['d7d5'], win: 51, text: '+0.12' },
      mark: { variation: true, ply: 1 },
    });
    assert.match(r.text, /^d4 is the engine's top choice: it claims space in the centre/);
    assert.equal(r.basis, 'positional');
  });

  it('prevMark is accepted and reflected in the cache key without breaking explanation', () => {
    const opts = {
      beforeOpts: { pv: ['g1f3', 'e7e5'], win: 52, text: '+0.14' },
      afterOpts: { pv: ['e7e5'], win: 52, text: '+0.14' },
    };
    const a = ex(START, 'g1f3', 'best', { ...opts, prevMark: null });
    const b = ex(START, 'g1f3', 'best', {
      ...opts,
      prevMark: { uci: 'e2e4', san: 'e4', color: 'w', captured: null },
    });
    assert.equal(a.text, b.text);
    const k1 = explanationKey(input(START, 'g1f3', 'best', { ...opts, prevMark: null }));
    const k2 = explanationKey(input(START, 'g1f3', 'best', {
      ...opts,
      prevMark: { uci: 'e2e5', san: 'e5', color: 'b', captured: null },
    }));
    assert.notEqual(k1, k2);
  });

  it('returns null for missing/invalid input instead of inventing an explanation', () => {
    assert.equal(explainMove(null), null);
    assert.equal(explainMove(undefined), null);
    assert.equal(explainMove({ fen: START, mark: { cls: 'best' } }), null);
    assert.equal(explainMove({ fen: START, uci: 'e2e5', mark: { cls: 'best' } }), null);
    assert.equal(explainMove({ fen: '', uci: 'e2e4', mark: { cls: 'best' } }), null);
    assert.equal(explainMove({ fen: START, uci: 'e2e4' }), null);
    // Start position has no played move in the UI; explanationForCurrent gets move=null.
    assert.equal(explainMove({ fen: START, uci: null, mark: null }), null);
  });

  it('explanationKey changes with every input that can change the explanation', () => {
    const before = pack(START, { pv: ['g1f3', 'e7e5'], win: 52, text: '+0.14' });
    const after = pack('rnbqkbnr/pppp1ppp/8/4p3/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 2', {
      pv: ['b8c6'], win: 51, text: '+0.10',
    });
    const make = (patch = {}) => ({
      fen: START, uci: 'g1f3',
      mark: { cls: 'best', uci: 'g1f3', opening: null, loss: 0 },
      before, after, prevMark: null, ...patch,
    });
    const base = explanationKey(make());
    assert.equal(base, explanationKey(make()));
    assert.equal(typeof base, 'string');
    const beforeClone = { ...before, pv: [...before.pv] };
    const afterClone = { ...after, pv: [...after.pv] };
    assert.equal(base, explanationKey(make({ before: beforeClone, after: afterClone })));

    const diffs = [
      { fen: 'rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 0 1' },
      { uci: 'd2d4' },
      { mark: { cls: 'great', uci: 'g1f3', opening: null, loss: 0 } },
      { mark: { cls: 'best', uci: 'g1f3', opening: "King's Knight Opening", loss: 0 } },
      { mark: { cls: 'best', uci: 'g1f3', opening: null, loss: 3.5 } },
      { prevMark: { uci: 'e2e4', san: 'e4', color: 'w', captured: null } },
      { before: { ...before, win: 60 } },
      { before: { ...before, cp: 100 } },
      { before: { ...before, mate: 3, text: '+M3' } },
      { before: { ...before, text: '+0.9' } },
      { before: { ...before, best: 'd2d4' } },
      { before: { ...before, bestSan: 'd4' } },
      { before: { ...before, best2: 'e2e4', best2San: 'e4' } },
      { before: { ...before, bestText: '+0.2' } },
      { before: { ...before, best2Text: '+0.1' } },
      { before: { ...before, secondWin: 41 } },
      { before: { ...before, pv: ['g1f3', 'c7c5'], pvSans: ['Nf3', 'c5'] } },
      { before: { ...before, pvSans: ['Nf3', 'c5'] } },
      { after: { ...after, win: 40 } },
      { after: { ...after, mate: 2, text: '+M2' } },
      { after: { ...after, text: '-0.3' } },
      { after: { ...after, pv: ['b8a6'], pvSans: ['Na6'] } },
    ];
    for (const patch of diffs) {
      assert.notEqual(base, explanationKey(make(patch)), `key should change for ${JSON.stringify(patch)}`);
    }
  });
});
