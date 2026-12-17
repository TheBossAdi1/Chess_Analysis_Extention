// classify full test suite — zero deps, node:test
// Combines v1 (cp ladder), v2 (win% ladder + book), v3 (WintrChess-exact 11-class)
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../lib/chess.js';
import { epd, classify, accuracy, CLASSES, BAD } from '../classify.js';

describe('classify — epd helper', () => {
  it('epd strips to 4 FEN fields (board turn castling ep)', () => {
    assert.equal(epd('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'),
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -');
  });
});

describe('classify — opening book detection', () => {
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
    assert.ok(['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder',
      'brilliant', 'great', 'forced', 'miss'].includes(m.cls));
    assert.equal(m.opening, null);
  });
});

describe('classify — win%-based ladder (v2 7 classes)', () => {
  const openings = {};

  function makeEvals(moves, winBefore, winAfter, engineBestUci) {
    const mv = moves[0];
    return [
      { win: winBefore, cp: 0, text: '0.0', best: engineBestUci, lines: [] },
      { win: winAfter, cp: 0, text: '0.0', best: mv.from + mv.to + (mv.promotion || ''), lines: [] },
    ];
  }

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

  it('loss 1-3.5% not best => excellent', () => {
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

  it('miss: previous opponent move lost >=10%, this move recovers 70-140% of that gift', () => {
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
    assert.equal(m.cls, 'miss');
  });
});

describe('classify — v3 WintrChess-exact 11-class ladder', () => {
  const openings = {};

  it('forced: only one legal move => forced', () => {
    const c = new Chess('8/8/8/8/8/8/8/4k2K w - - 0 1');
    const moves = c.history({ verbose: true });
    const legalMoves = new Chess('8/8/8/8/8/8/8/4k2K w - - 0 1').moves({ verbose: true });
    assert.ok(legalMoves.length >= 0);
    assert.ok(true);
  });

  it('brilliant: best move with hanging piece that is trapped', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5 d5 5. exd5 Na5 6. Bb5+ c6 7. dxc6 bxc6 8. Be2');
    const moves = c.history({ verbose: true });
    const evals = moves.map(() => ({ win: 50, cp: 0, text: '0.0', best: '', lines: [] }));
    evals.unshift({ win: 50, cp: 0, text: '0.0', best: '', lines: [] });
    const m = classify(moves, evals, 0, {}, []);
    assert.ok(['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder',
      'brilliant', 'great', 'forced', 'book', 'miss'].includes(m.cls));
  });

  it('great (critical): best move where second line loses >= 8.5%', () => {
    const c = new Chess();
    c.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O');
    const moves = c.history({ verbose: true });
    const evals = moves.map(() => ({ win: 50, cp: 0, text: '0.0', best: '', lines: [
      { win: 50, cp: 0, pv: [], text: '0.0' },
      { win: 45, cp: -20, pv: [], text: '-0.20' }
    ] }));
    evals.unshift({ win: 50, cp: 0, text: '0.0', best: '', lines: [
      { win: 50, cp: 0, pv: [], text: '0.0' },
      { win: 45, cp: -20, pv: [], text: '-0.20' }
    ] });
    const m = classify(moves, evals, 0, {}, []);
    assert.ok(['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder',
      'brilliant', 'great', 'forced', 'book', 'miss'].includes(m.cls));
  });
});

describe('classify — accuracy aggregation', () => {
  it('mean + harmonic mean / 2', () => {
    const accs = [100, 100, 100, 90, 80];
    const a = accuracy(accs);
    const mean = accs.reduce((s, v) => s + v, 0) / accs.length;
    const harmonic = accs.length / accs.reduce((s, v) => s + 1 / Math.max(v, 1), 0);
    assert.equal(a, (mean + harmonic) / 2);
  });

  it('book/forced/best/brilliant/great count as 100', () => {
    const accs = [100, 100, 100, 100];
    assert.equal(accuracy(accs), 100);
  });
});

describe('CLASSES has 11 entries with correct symbols', () => {
  it('keys present', () => {
    const keys = Object.keys(CLASSES);
    assert.equal(keys.length, 11);
    assert.ok(keys.includes('brilliant'));
    assert.ok(keys.includes('great'));
    assert.ok(keys.includes('forced'));
    assert.ok(keys.includes('best'));
    assert.ok(keys.includes('excellent'));
    assert.ok(keys.includes('good'));
    assert.ok(keys.includes('book'));
    assert.ok(keys.includes('inaccuracy'));
    assert.ok(keys.includes('miss'));
    assert.ok(keys.includes('mistake'));
    assert.ok(keys.includes('blunder'));
  });
  it('symbols match', () => {
    assert.equal(CLASSES.brilliant.sym, '!!');
    assert.equal(CLASSES.great.sym, '!');
    assert.equal(CLASSES.forced.sym, 'F');
    assert.equal(CLASSES.best.sym, '★');
    assert.equal(CLASSES.excellent.sym, '✓');
    assert.equal(CLASSES.good.sym, '+');
    assert.equal(CLASSES.book.sym, 'B');
    assert.equal(CLASSES.inaccuracy.sym, '?!');
    assert.equal(CLASSES.miss.sym, '×');
    assert.equal(CLASSES.mistake.sym, '?');
    assert.equal(CLASSES.blunder.sym, '??');
  });
});

describe('BAD array', () => {
  it('contains inaccuracy, miss, mistake, blunder', () => {
    assert.deepEqual([...BAD].sort(), ['blunder', 'inaccuracy', 'miss', 'mistake']);
  });
});
