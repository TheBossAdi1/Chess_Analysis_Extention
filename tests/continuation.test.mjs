import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../lib/chess.js';
import { ReviewTree } from '../positions.js';
import { canonicalFen, replayLine, formatTokens, packLines, originFor } from '../continuation.js';

const START = new Chess().fen();

test('canonical FEN ignores only an unusable en-passant target', () => {
  const after = fenAfter(['e4']);
  assert.equal(canonicalFen(after.replace(' KQkq - ', ' KQkq e3 ')), after);
  const ep = fenAfter(['e4', 'a6', 'e5', 'd5']);
  assert.equal(canonicalFen(ep), ep);
  assert.notEqual(canonicalFen(ep.replace(' d6 ', ' - ')), ep);
  assert.equal(canonicalFen('not a complete FEN'), null);
});

function fenAfter(sans) {
  const game = new Chess();
  for (const san of sans) game.move(san);
  return game.fen();
}

test('replayLine validates and replays a legal UCI principal variation', () => {
  const line = replayLine(START, ['e2e4', 'e7e5', 'g1f3']);
  assert.equal(line.error, null);
  assert.equal(line.complete, true);
  assert.equal(line.terminal, null);
  assert.deepEqual(line.moves.map((m) => m.san), ['e4', 'e5', 'Nf3']);
  assert.deepEqual(line.moves.map((m) => m.uci), ['e2e4', 'e7e5', 'g1f3']);
  assert.equal(line.moves[0].color, 'w');
  assert.equal(line.moves[1].color, 'b');
  assert.ok(line.moves.every((m) => m.after));
  assert.equal(line.finalFen, fenAfter(['e4', 'e5', 'Nf3']));
});

test('replayLine handles castling, en passant and promotion', () => {
  const castle = replayLine(fenAfter(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6']), ['e1g1']);
  assert.deepEqual(castle.moves.map((m) => m.san), ['O-O']);
  assert.equal(castle.complete, true);

  const ep = replayLine(fenAfter(['e4', 'a6', 'e5', 'd5']), ['e5d6']);
  assert.deepEqual(ep.moves.map((m) => m.san), ['exd6']);
  assert.equal(ep.moves[0].captured, 'p');

  const promo = replayLine('8/P6k/8/8/8/8/7K/8 w - - 0 1', ['a7a8q']);
  assert.deepEqual(promo.moves.map((m) => m.san), ['a8=Q']);
  assert.equal(promo.moves[0].promotion, 'q');
});

test('replayLine stops at the first illegal move and reports it', () => {
  const line = replayLine(START, ['e2e4', 'e7e5', 'e4f5']);
  assert.equal(line.moves.length, 2);
  assert.equal(line.error, 'illegal');
  assert.equal(line.complete, false);
});

test('replayLine never continues past a terminal position', () => {
  // Fool's mate: after 1.f3 e5 2.g4, Qh4# ends the game.
  const before = fenAfter(['f3', 'e5', 'g4']);
  const mate = replayLine(before, ['d8h4']);
  assert.equal(mate.terminal, 'mate');
  assert.equal(mate.complete, true);
  assert.deepEqual(mate.moves.map((m) => m.san), ['Qh4#']);

  // An engine line that keeps going after mate must be cut off.
  const padded = replayLine(before, ['d8h4', 'e1f2', 'a2a3']);
  assert.equal(padded.moves.length, 1);
  assert.equal(padded.terminal, 'mate');
  assert.equal(padded.complete, false);
});

test('replayLine flags stalemate and rejects broken input', () => {
  const stale = replayLine('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1', []);
  assert.equal(stale.terminal, 'stalemate');
  assert.equal(stale.moves.length, 0);

  assert.equal(replayLine('not-a-fen', ['e2e4']).error, 'bad-fen');
  assert.equal(replayLine(START, 'e2e4').error, 'bad-input');
  assert.equal(replayLine(START, [null, 42, 'e2e4']).moves.length, 0);
});

test('formatTokens numbers moves from the starting position', () => {
  const line = replayLine(START, ['e2e4', 'e7e5', 'g1f3', 'b8c6']);
  const tokens = formatTokens(START, line.moves);
  assert.deepEqual(tokens.map((t) => `${t.label}${t.san}`), ['1.e4', '1...e5', '2.Nf3', '2...Nc6']);
  assert.deepEqual(tokens.map((t) => t.white), [true, false, true, false]);

  // Black to move at move 24 renders "24..." first, then "25.".
  const blackFen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b kq - 0 24'
    .replace(/^r1bqkbnr/, 'rnbqkbnr'); // keep a legal-looking board; only fields matter
  const mid = formatTokens(blackFen, [{ san: 'Qd7' }, { san: 'Re1' }]);
  assert.deepEqual(mid.map((t) => `${t.label}${t.san}`), ['24...Qd7', '25.Re1']);
});

test('packLines serves one line from old caches and every stored line from new packs', () => {
  const oldPack = {
    win: 52, text: '+0.3', cp: 30, mate: null,
    best: 'e2e4', pv: ['e2e4', 'e7e5'], pvSans: ['e4', 'e5'],
  };
  const old = packLines(START, oldPack);
  assert.equal(old.length, 1);
  assert.equal(old[0].rank, 1);
  assert.equal(old[0].text, '+0.3');
  assert.deepEqual(old[0].san, ['e4', 'e5']);
  assert.equal(old[0].complete, true);

  const newPack = {
    win: 52, text: '+0.3', pv: ['e2e4', 'e7e5'],
    contLines: [
      { win: 52, text: '+0.3', cp: 30, mate: null, pv: ['e2e4', 'e7e5', 'g1f3'] },
      { win: 49.5, text: '+0.1', cp: 10, mate: null, pv: ['d2d4', 'd7d5'] },
    ],
  };
  const lines = packLines(START, newPack);
  assert.deepEqual(lines.map((l) => l.rank), [1, 2]);
  assert.deepEqual(lines[0].san, ['e4', 'e5', 'Nf3']);
  assert.deepEqual(lines[1].uci, ['d2d4', 'd7d5']);

  // A stored line whose first move is illegal is dropped, not fabricated.
  const broken = packLines(START, { contLines: [{ win: 50, text: '0.0', pv: ['e4e4'] }] });
  assert.deepEqual(broken, []);

  // Nothing playable → no lines at all.
  assert.deepEqual(packLines(START, { pv: [] }), []);
  assert.deepEqual(packLines(START, null), []);

  // maxLines caps how many are surfaced.
  assert.equal(packLines(START, newPack, { maxLines: 1 }).length, 1);
});

test('packLines keeps a truncated cached line but marks it incomplete', () => {
  const pack = { pv: ['e2e4', 'e7e5', 'x9x9'], pvSans: ['e4', 'e5'] };
  const lines = packLines(START, pack);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].moves.length, 2);
  assert.equal(lines[0].complete, false);
});

test('packLines reports terminal lines with mate formatting data', () => {
  const before = fenAfter(['f3', 'e5', 'g4']);
  const lines = packLines(before, { contLines: [{ win: 0, text: '-M1', mate: -1, pv: ['d8h4'] }] });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].terminal, 'mate');
  assert.deepEqual(lines[0].san, ['Qh4#']);
});

test('originFor maps best/consequence/here to the right tree nodes', () => {
  const parent = { fen: 'parent' };
  const edge = { parent, fen: 'edge' };
  const current = { fen: 'current' };
  assert.equal(originFor(edge, current, 'best'), parent);
  assert.equal(originFor(edge, current, 'consequence'), edge);
  assert.equal(originFor(edge, current, 'here'), current);
  assert.equal(originFor(null, current, 'best'), null);
  assert.equal(originFor(null, current, 'consequence'), current);
});

test('materializing a continuation twice never duplicates variation nodes', () => {
  const pgn = '[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0';
  const game = new Chess();
  game.loadPgn(pgn);
  const marks = game.history({ verbose: true }).map((m) => ({ uci: m.lan, san: m.san, cls: 'best', loss: 0, acc: 99 }));
  const evals = Array.from({ length: marks.length + 1 }, () => ({ win: 50, text: '0.0', best: null }));
  const tree = new ReviewTree(pgn, marks, evals);
  const origin = tree.main[4];
  const line = replayLine(origin.fen, ['f1c4', 'g8f6']);
  const play = () => {
    const nodes = [];
    let parent = origin;
    for (const m of line.moves) {
      parent = tree.child(parent, m.uci);
      nodes.push(parent);
    }
    return nodes;
  };
  const first = play();
  const count = tree.nodes.length;
  const again = play();
  assert.deepEqual(again, first);
  assert.equal(tree.nodes.length, count);
  assert.equal(tree.child(origin, 'f1c4'), first[0]);
  assert.equal(first[1].parent, first[0]);
});
