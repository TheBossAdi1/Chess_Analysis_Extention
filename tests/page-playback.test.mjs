import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Chess } from '../lib/chess.js';

const script = readFileSync(new URL('../page.js', import.meta.url), 'utf8');

function fixture() {
  const chess = new Chess();
  const location = { href: 'https://www.chess.com/analysis', origin: 'https://www.chess.com' };
  let result = '1-0', calls = 0, listener, reply;
  const game = {
    getPGN: () => `[Result "${result}"]`,
    getFEN: () => chess.fen(),
    getLegalMoves: () => chess.moves({ verbose: true }),
    move: move => { calls++; assert.equal(move.userGenerated, false); chess.move(move); },
  };
  const window = {
    addEventListener: (_, fn) => { listener = fn; },
    postMessage: value => { reply = value; },
  };
  const board = { game };
  const document = { querySelector: () => board };
  runInNewContext(script, { window, document, location, URL });
  return {
    send(data = {}) {
      listener({ source: window, data: { source: 'adinalysis', type: 'board-move',
        url: location.href, before: chess.fen(), from: 'e2', to: 'e4', ...data } });
      return reply;
    },
    setResult(value) { result = value; },
    setPage(path) { location.href = location.origin + path; },
    replaceGame() { board.game = { ...game }; },
    game, chess, calls: () => calls,
  };
}

test('bridge checks the current board result on every command', () => {
  const f = fixture();
  assert.equal(f.send({ type: 'board-capabilities' }).move, true);
  f.setResult('*');
  assert.equal(f.send().reason, 'unfinished');
  assert.equal(f.send({ type: 'board-nav', key: 'left' }).reason, 'unfinished');
  assert.equal(f.calls(), 0);
});

test('bridge rejects wrong game, stale FEN and moves absent from the native legal list', () => {
  const f = fixture();
  assert.equal(f.send({ type: 'board-capabilities' }).move, true);
  assert.equal(f.send({ url: 'https://www.chess.com/game/live/1' }).reason, 'stale');
  assert.equal(f.send({ before: '' }).reason, 'stale');
  assert.equal(f.send({ to: 'e5' }).reason, 'rejected');
  assert.equal(f.calls(), 0);
  const reply = f.send();
  assert.equal(reply.ok, true);
  assert.equal(reply.fen, f.chess.fen());
  assert.equal(f.calls(), 1);
});

test('a replaced native game cannot reuse the previous board capability', () => {
  const f = fixture();
  assert.equal(f.send({ type: 'board-capabilities' }).move, true);
  f.replaceGame();
  assert.equal(f.send().reason, 'stale');
  assert.equal(f.calls(), 0);
});

test('a live play surface cannot enable playback, even with a finished PGN', () => {
  const f = fixture();
  f.setPage('/play/online');
  assert.equal(f.send({ type: 'board-capabilities' }).move, false);
  assert.equal(f.send().reason, 'unfinished');
  assert.equal(f.calls(), 0);
});
