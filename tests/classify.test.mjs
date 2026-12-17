// classify v2-era tests — zero deps, node:test
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../lib/chess.js';
import { epd, classify, accuracy, CLASSES } from '../classify.js';

describe('classify v2 — epd helper', () => {
  it('epd strips to 4 FEN fields (board turn castling ep)', () => {
    assert.equal(epd('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'),
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -');
  });
});

describe('classify v2 — opening book detection', () => {
  const openings = {
    'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq': 'Starting Position',
    'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq': "King's Pawn Game",
    'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq': "King's Pawn Game: King's Pawn Accepted",
  };

  it('book class and opening name on known position', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5');
    const moves = c.history({ verbose: true });
    const evals = moves.map(() => ({ win: 50, cp: 0, text: '0.0', best: 'e2e4', lines: [] }));
    evals.unshift({ win: 50, cp: 0, text: '0.0', best: 'e2e4', lines: [] });

    const m = classify(moves, evals, 1, openings, []);
    assert.equal(m.cls, 'book');
    assert.equal(m.opening, "King's Pawn Game: King's Pawn Accepted");
  });

  it('non-book position gets win%-based class', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6');
    const moves = c.history({ verbose: true });
    const evals = moves.map(() => ({ win: 50, cp: 0, text: '0.0', best: 'g1f3', lines: [] }));
    evals.unshift({ win: 50, cp: 0, text: '0.0', best: 'e2e4', lines: [] });

    const m = classify(moves, evals, 2, openings, []);
    assert.ok(['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder'].includes(m.cls));
    assert.equal(m.opening, null);
  });
});

describe('classify v2 — win%-based ladder', () => {
  const openings = {};

  it('loss < 1% on best move => best', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5');
    const moves = c.history({ verbose: true });
    const evals = [
      { win: 52, cp: 14, text: '+0.14', best: 'e2e4', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'e7e5', lines: [] },
      { win: 52, cp: 14, text: '+0.14', best: 'g1f3', lines: [] },
      { win: 51.5, cp: 13, text: '+0.13', best: 'b8c6', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'f1b5', lines: [] },
      { win: 50.5, cp: 11, text: '+0.11', best: 'a7a6', lines: [] },
    ];
    const m = classify(moves, evals, 2, openings, []);
    assert.equal(m.cls, 'best');
  });

  it('loss 1-3.5% => excellent', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6');
    const moves = c.history({ verbose: true });
    const evals = [
      { win: 52, cp: 14, text: '+0.14', best: 'e2e4', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'e7e5', lines: [] },
      { win: 52, cp: 14, text: '+0.14', best: 'b1c3', lines: [] },
      { win: 50.5, cp: 11, text: '+0.11', best: 'b8c6', lines: [] },
      { win: 50, cp: 10, text: '+0.10', best: 'f1b5', lines: [] },
      { win: 49, cp: 9, text: '+0.09', best: 'a7a6', lines: [] },
    ];
    const m = classify(moves, evals, 2, openings, []);
    assert.equal(m.cls, 'excellent');
  });

  it('loss 3.5-7% => good', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4');
    const moves = c.history({ verbose: true });
    const evals = [
      { win: 52, cp: 14, text: '+0.14', best: 'e2e4', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'e7e5', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'g1f3', lines: [] },
      { win: 50.5, cp: 11, text: '+0.11', best: 'b8c6', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'f1c4', lines: [] },
      { win: 47, cp: 8, text: '+0.08', best: 'a7a6', lines: [] },
      { win: 46, cp: 7, text: '+0.07', best: 'g8f6', lines: [] },
    ];
    const m = classify(moves, evals, 4, openings, []);
    assert.equal(m.cls, 'good');
  });

  it('loss 7-10% => inaccuracy', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6');
    const moves = c.history({ verbose: true });
    const evals = [
      { win: 52, cp: 14, text: '+0.14', best: 'e2e4', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'e7e5', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'g1f3', lines: [] },
      { win: 50.5, cp: 11, text: '+0.11', best: 'b8c6', lines: [] },
      { win: 47, cp: 8, text: '+0.08', best: 'f1c4', lines: [] },
      { win: 40, cp: 5, text: '+0.05', best: 'g8f6', lines: [] },
      { win: 40, cp: 5, text: '+0.05', best: 'e8g8', lines: [] },
    ];
    const m = classify(moves, evals, 4, openings, []);
    assert.equal(m.cls, 'inaccuracy');
  });

  it('loss 10-20% => mistake', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O');
    const moves = c.history({ verbose: true });
    const evals = [
      { win: 52, cp: 14, text: '+0.14', best: 'e2e4', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'e7e5', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'g1f3', lines: [] },
      { win: 50.5, cp: 11, text: '+0.11', best: 'b8c6', lines: [] },
      { win: 47, cp: 8, text: '+0.08', best: 'f1b5', lines: [] },
      { win: 40, cp: 5, text: '+0.05', best: 'g8f6', lines: [] },
      { win: 40, cp: 5, text: '+0.05', best: 'h1f1', lines: [] },
      { win: 25, cp: -20, text: '-0.20', best: 'f8e7', lines: [] },
    ];
    const m = classify(moves, evals, 6, openings, []);
    assert.equal(m.cls, 'mistake');
  });

  it('loss > 20% => blunder', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O');
    const moves = c.history({ verbose: true });
    const evals = [
      { win: 52, cp: 14, text: '+0.14', best: 'e2e4', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'e7e5', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'g1f3', lines: [] },
      { win: 50.5, cp: 11, text: '+0.11', best: 'b8c6', lines: [] },
      { win: 47, cp: 8, text: '+0.08', best: 'f1b5', lines: [] },
      { win: 40, cp: 5, text: '+0.05', best: 'g8f6', lines: [] },
      { win: 40, cp: 5, text: '+0.05', best: 'h1f1', lines: [] },
      { win: 10, cp: -80, text: '-0.80', best: 'f8e7', lines: [] },
    ];
    const m = classify(moves, evals, 6, openings, []);
    assert.equal(m.cls, 'blunder');
  });

  // v2 doesn't have 'miss' class — that's added in v3. This test documents
  // that a move recovering a large gift is classified as 'mistake' in v2.
  it('v2: previous opponent move lost >=10%, this move recovers gift => mistake (no miss class in v2)', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O');
    const moves = c.history({ verbose: true });
    const evals = [
      { win: 52, cp: 14, text: '+0.14', best: 'e2e4', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'e7e5', lines: [] },
      { win: 51, cp: 12, text: '+0.12', best: 'g1f3', lines: [] },
      { win: 50.5, cp: 11, text: '+0.11', best: 'b8c6', lines: [] },
      { win: 47, cp: 8, text: '+0.08', best: 'f1b5', lines: [] },
      { win: 50, cp: 10, text: '+0.10', best: 'a7a6', lines: [] },
      { win: 47, cp: 8, text: '+0.08', best: 'b5a4', lines: [] },
      { win: 30, cp: -30, text: '-0.30', best: 'g8e7', lines: [] },
      { win: 42, cp: -10, text: '-0.10', best: 'f8e7', lines: [] },
    ];
    const prevMarks = [
      { cls: 'best', loss: 0 },
      { cls: 'best', loss: 0 },
      { cls: 'best', loss: 0 },
      { cls: 'best', loss: 0 },
      { cls: 'best', loss: 0 },
      { cls: 'best', loss: 0 },
      { cls: 'blunder', loss: 17 },
    ];
    const m = classify(moves, evals, 7, {}, prevMarks);
    assert.equal(m.cls, 'mistake');
  });
});

describe('classify v2 — accuracy aggregation', () => {
  it('mean + harmonic mean / 2', () => {
    const accs = [100, 100, 100, 90, 80];
    const a = accuracy(accs);
    const mean = accs.reduce((s, v) => s + v, 0) / accs.length;
    const harmonic = accs.length / accs.reduce((s, v) => s + 1 / Math.max(v, 1), 0);
    assert.equal(a, (mean + harmonic) / 2);
  });

  it('book moves count as 100', () => {
    const accs = [100, 100, 100, 100];
    assert.equal(accuracy(accs), 100);
  });
});

describe('CLASSES v2 has 7 entries with correct symbols', () => {
  it('keys present', () => {
    assert.deepEqual(Object.keys(CLASSES).sort(), ['best', 'blunder', 'book', 'excellent', 'good', 'inaccuracy', 'mistake']);
  });
  it('symbols match', () => {
    assert.equal(CLASSES.best.sym, '★');
    assert.equal(CLASSES.excellent.sym, '✓');
    assert.equal(CLASSES.good.sym, '+');
    assert.equal(CLASSES.book.sym, 'B');
    assert.equal(CLASSES.inaccuracy.sym, '?!');
    assert.equal(CLASSES.mistake.sym, '?');
    assert.equal(CLASSES.blunder.sym, '??');
  });
});
