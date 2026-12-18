import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../lib/chess.js';
import { ReviewTree } from '../positions.js';
import { classify } from '../classify.js';
import { terminalEval } from '../engine.js';

function review() {
  const game = new Chess();
  game.loadPgn('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0');
  const marks = game.history({ verbose: true }).map(m => Object.freeze({ uci: m.lan, san: m.san }));
  const evals = Array.from({ length: 7 }, (_, i) => Object.freeze({ win: 50 + i }));
  return new ReviewTree(game.pgn(), Object.freeze(marks), Object.freeze(evals));
}

test('branches at the same ply retain separate moves and restore the original node', () => {
  const tree = review();
  tree.current = tree.main[1];
  const game = new Chess(tree.current.fen);
  const path = [];
  for (const token of ['c5', 'Nf3', 'd6', 'd4', 'cxd4']) {
    const move = game.move(token);
    const node = tree.resolve({ fen: game.fen() });
    assert.equal(node.uci, move.lan);
    assert.equal(node.parent, tree.current);
    assert.equal(node.main, false);
    path.push(node);
    tree.current = node;
  }
  assert.deepEqual(tree.pending(tree.current), path);
  tree.current = tree.resolve({ fen: path[1].fen });
  assert.equal(tree.current, path[1]);
  const fork = tree.resolve({ line: ['e4', 'c5', 'Nf3', 'Nc6'] });
  assert.equal(fork.parent, path[1]);
  assert.notEqual(fork, tree.main[4]);
  assert.notEqual(fork, path[2]);
  fork.mark = { cls: 'great' };
  tree.current = fork;
  assert.equal(tree.resolve({ fen: path[2].fen }), path[2]);
  assert.equal(tree.resolve({ fen: fork.fen }).mark.cls, 'great');
  assert.equal(tree.resolve({ fen: tree.main[4].fen }), tree.main[4]);
  assert.equal(tree.main[4].mark.san, 'Nc6');
  assert.equal(tree.main[4].evaluation.win, 54);
});

test('transposed moves keep their own parent and repetition counters', () => {
  const tree = review();
  const a = tree.resolve({ line: ['Nf3', 'Nf6', 'Nc3', 'Nc6'] });
  const b = tree.resolve({ line: ['Nc3', 'Nc6', 'Nf3', 'Nf6'] });
  assert.equal(a.fen, b.fen);
  assert.notEqual(a, b);
  assert.equal(tree.resolve({ fen: a.fen, last: 'Nc6' }), a);
  assert.equal(tree.resolve({ fen: b.fen, last: 'Nf6' }), b);
  const repeated = tree.resolve({ line: ['Nf3', 'Nf6', 'Ng1', 'Ng8'] });
  assert.equal(tree.resolve({ fen: repeated.fen }), repeated);
  assert.equal(tree.resolve({ fen: tree.main[0].fen }), tree.main[0]);
});

for (const [name, fen, san] of [
  ['capture', '4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1', 'exd5'],
  ['promotion', '7k/P7/8/8/8/8/8/7K w - - 0 1', 'a8=Q+'],
  ['black underpromotion', '7k/8/8/8/8/8/p7/7K b - - 0 1', 'a1=N'],
  ['short castling', '4k3/8/8/8/8/8/8/4K2R w K - 0 1', 'O-O'],
  ['long castling', 'r3k3/8/8/8/8/8/8/4K3 b q - 0 1', 'O-O-O'],
  ['en passant', '7k/8/8/3pP3/8/8/8/7K w - d6 0 2', 'exd6'],
  ['mate', '7k/8/5KQ1/8/8/8/8/8 w - - 0 1', 'Qg7#'],
]) {
  test(`infer ${name} from visible squares without a board API`, () => {
    const tree = new ReviewTree(`[FEN "${fen}"]`, [], []);
    const game = new Chess(fen);
    const expected = game.move(san);
    const node = tree.resolve({ board: game.fen().split(' ')[0] });
    assert.equal(node.uci, expected.lan);
    assert.equal(node.fen, game.fen());
    assert.equal(node.san, san);
    if (name === 'mate') {
      const ev = terminalEval(new Chess(node.fen));
      assert.equal(ev.terminal, 'mate');
      assert.equal(ev.best, undefined);
      assert.equal(ev.win, 100);
    }
  });
}

test('an illegal jump must not borrow a same-index evaluation', () => {
  const tree = review();
  assert.equal(tree.resolve({ board: '4k3/8/8/8/8/8/8/4K3', ply: 1 }), null);
});

test('FEN leads while pieces lag, and pieces lead while FEN lags', () => {
  let tree = review();
  tree.current = tree.main[1]; // after 1. e4
  const game = new Chess(tree.current.fen);
  game.move('c5');
  const staleBoard = tree.current.board;
  const newFen = game.fen();
  const newBoard = newFen.split(' ')[0];
  assert.equal(tree.resolve({ fen: newFen, board: staleBoard }).san, 'c5');

  tree = review();
  tree.current = tree.main[1];
  assert.equal(tree.resolve({ fen: tree.current.fen, board: newBoard }).san, 'c5');
  assert.equal(tree.resolve({
    fen: tree.current.fen, board: newBoard, line: ['e4', 'c5'],
  }).san, 'c5');
});

test('a direct jump into a nested PGN variation recovers every missed edge', () => {
  const tree = review();
  const game = new Chess();
  game.loadPgn('1. e4 c5 2. Nf3 Nc6 3. Bb5');
  tree.indexPgn('[Result "1-0"]\n\n1.e4 e5 (1... c5 {Sicilian} 2.Nf3 d6 (2...Nc6 3.Bb5!)) 2.Nf3 Nc6 3.Bb5 a6 1-0');
  const position = tree.resolve({ fen: game.fen() });
  assert.deepEqual(tree.pending(position).map(n => n.san), ['c5', 'Nf3', 'Nc6', 'Bb5']);
});

test('first alternative can be a Miss based on the parent move', () => {
  const move = new Chess().move('e4');
  const scores = [{ win: 62, cp: 120, best: 'd2d4' }, { win: 50, cp: 0 }];
  assert.equal(classify([move], scores, 0, {}, [], {}, { loss: 13 }).cls, 'miss');
  assert.equal(classify([move], scores, 0, {}).cls, 'mistake');
});

test('checking sacrifices never produce an escape that captures a king', () => {
  const game = new Chess();
  game.loadPgn('1. e4 e5 2. Bc4 Nc6');
  const move = game.move('Bxf7+');
  const scores = [{ win: 50, cp: 0, best: move.lan }, { win: 50, cp: 0 }];
  assert.equal(classify([move], scores, 0, {}).loss, 0);
});
