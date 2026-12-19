import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../lib/chess.js';
import { ReviewTree } from '../positions.js';
import { buildQueue, retryPosition, legalAttempt, nativeAttempt, reviewRoute, boardSquares,
  newSession, summarize, blankProgress, applyAttempt } from '../training.js';
import { gradeAttempt, knownAttempt, matchesAttempt, acceptableAlternatives } from '../training-eval.js';
import { retryHint, answerEvidence, numberedLine } from '../training-hints.js';
import { writeRetry, readRetries, retryStorageKey } from '../training-storage.js';
import { cleanupGameCache, isPersistentKey } from '../storage.js';

const engine = (win, cp, extra = {}) => ({ win, cp, text: String(cp / 100), ...extra });
const FEN = new Chess().fen();
const before = engine(57, 78, { best: 'e2e4', pv: ['e2e4', 'e7e5'],
  contLines: [engine(57, 78, { pv: ['e2e4', 'e7e5'] }), engine(56, 70, { pv: ['d2d4', 'd7d5'] })] });
const after = engine(43, -76);
const original = { uci: 'f2f3', san: 'f3', cls: 'mistake', color: 'w', loss: 14 };
const position = {
  id: '1', fen: FEN, before, after, original, color: 'w', config: { depth: 17 },
};

test('eligible positions use the exact parent FEN for both colors; reports remain immutable', () => {
  const marks = Object.freeze([Object.freeze(original), Object.freeze({
    uci: 'e7e5', san: 'e5', cls: 'miss', color: 'b', loss: 21,
  })]);
  const evals = Object.freeze([before, { ...after, best: 'd7d5' }, engine(60, 110)]);
  const tree = new ReviewTree('[Result "1-0"]\n1.f3 e5 1-0', marks, evals);
  const white = retryPosition(tree.main[1], 17);
  const black = retryPosition(tree.main[2], 17);
  assert.equal(white.fen, FEN);
  assert.equal(black.fen, tree.main[1].fen);
  assert.equal(black.color, 'b');
  assert.equal(retryPosition(tree.main[0], 17), null);
  assert.equal(retryPosition({ ...tree.main[2], mark: { cls: 'best' } }, 17), null);
  assert.equal(retryPosition({ ...tree.main[2], evaluation: null }, 17), null);
  white.before.pv.pop();
  assert.equal(evals[0].pv.length, 2);
  assert.deepEqual(buildQueue([white, black]).map(p => p.color), ['b', 'w']);
  assert.deepEqual(buildQueue([white, black], { color: 'w' }).map(p => p.color), ['w']);
  assert.deepEqual(buildQueue([white, black], { classes: ['miss'] }).map(p => p.color), ['b']);
  assert.deepEqual(buildQueue([white, black], { order: 'chronological' }).map(p => p.color), ['w', 'b']);
  assert.deepEqual(buildQueue([white, black], { order: 'random', random: () => 0 }).map(p => p.color), ['w', 'b']);
  assert.equal(buildQueue([white, { ...white, fen: white.fen.replace('0 1', '9 10') }]).length, 1);
});

test('uses cached exact-best and MultiPV scores; legacy second choice needs an evaluation', () => {
  const best = legalAttempt(FEN, 'e2e4'), equal = legalAttempt(FEN, 'd2d4');
  assert.equal(gradeAttempt(position, best, knownAttempt(position, best)).kind, 'best');
  assert.equal(gradeAttempt(position, equal, knownAttempt(position, equal)).kind, 'equal');
  assert.equal(acceptableAlternatives(position)[0].move.lan, equal.lan);
  const legacy = { ...position, before: { ...before, contLines: undefined, best2: equal.lan, secondWin: 56 } };
  assert.equal(knownAttempt(legacy, equal), null);
  assert.match(numberedLine(legacy), /1\. e4 e5/);
});

test('accepts a measured improvement without changing grading, rejects weak and original moves', () => {
  const m = legalAttempt(FEN, 'c2c4');
  assert.equal(gradeAttempt(position, m, engine(52, 23)).kind, 'improvement');
  assert.equal(gradeAttempt(position, m, engine(45, -54)).kind, 'insufficient');
  assert.equal(gradeAttempt(position, m, engine(34, -183)).kind, 'incorrect');
  assert.equal(gradeAttempt(position, legalAttempt(FEN, original.uci), after).accepted, false);
  const balanced = { ...position, before: engine(50, 0), after: engine(39, -100) };
  assert.equal(gradeAttempt(balanced, m, engine(50, 0)).kind, 'equal');
});

test('preserves forced mates for either color and does not equate shorter forced losses', () => {
  const m = { lan: 'g7g6' };
  const black = { color: 'b', original: { uci: 'h7h6' }, before: engine(0, null, { mate: -2 }), after: engine(30, -220) };
  assert.equal(gradeAttempt(black, m, engine(0, null, { mate: -6 })).kind, 'equal');
  assert.equal(gradeAttempt(black, m, engine(1, -999)).kind, 'incorrect');
  assert.equal(gradeAttempt({ ...black, before: engine(100, null, { mate: 5 }) },
    m, engine(100, null, { mate: 2 })).kind, 'incorrect');
});

test('supports castling, en passant and explicit underpromotion', () => {
  assert.equal(legalAttempt('r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1', 'e8c8').san, 'O-O-O');
  assert.equal(legalAttempt('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', 'e5d6').san, 'exd6');
  assert.equal(legalAttempt('4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8n').promotion, 'n');
  assert.equal(legalAttempt('4k3/P7/8/8/8/8/8/4K3 w - - 0 1', 'a7a8'), null);
  assert.equal(legalAttempt('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'e1e2'), null);
  assert.equal(boardSquares(false)[0], 'a8');
  assert.equal(boardSquares(true)[0], 'h1');
});

test('native attempts require an exact anchored FEN, an immediate child, and matching visible pieces', () => {
  const anchor = { fen: FEN }, move = legalAttempt(FEN, 'e2e4');
  const snapshot = { fen: move.after, board: move.after.split(' ')[0], node: { parent: anchor, uci: move.lan } };
  assert.equal(nativeAttempt(position, anchor, snapshot).lan, move.lan);
  assert.equal(nativeAttempt(position, anchor, { ...snapshot, board: 'wrong' }), null);
  assert.equal(nativeAttempt(position, anchor, { ...snapshot, fen: move.after.replace(/ 0 1$/, ' 9 2') }), null);
  assert.equal(nativeAttempt(position, { ...anchor }, snapshot), null);
  assert.equal(reviewRoute('/play/online'), false);
  assert.equal(reviewRoute('/game/live/123'), true);
  assert.equal(reviewRoute('/analysis'), true);
});

test('progressive hints never disclose the full SAN or destination before reveal', () => {
  const evidence = answerEvidence(position);
  assert.match(retryHint(evidence, 1).text, /center/);
  assert.match(retryHint({ move: evidence.move, improvement: null }, 1).text, /No specific concept was verified/);
  assert.match(retryHint(evidence, 2).text, /pawn/);
  assert.equal(retryHint(evidence, 3).square, 'e2');
  for (const n of [1, 2, 3]) assert.doesNotMatch(retryHint(evidence, n).text, /e4/);
});

test('reply validation rejects stale IDs, wrong lane, wrong FEN and mismatched engine depth', () => {
  const m = legalAttempt(FEN, 'e2e4');
  const job = { id: 'now', p: position, move: m };
  const reply = { type: 'variation-done', training: true, id: 'now', fen: FEN, uci: m.lan,
    after: m.after, depth: 17, score: before };
  assert.equal(matchesAttempt(job, reply), true);
  for (const wrong of [{ id: 'old' }, { training: false }, { after: FEN }, { depth: 16 }])
    assert.equal(matchesAttempt(job, { ...reply, ...wrong }), false);
});

test('training data survives cache expiry, resumes at the same FEN, and rejects concurrent stale writes', async () => {
  const map = { game_123: { ts: 1 } };
  const area = {
    get: async keys => structuredClone(keys ? { [keys]: map[keys] } : map),
    set: async items => { Object.assign(map, structuredClone(items)); },
    remove: async keys => { for (const key of keys) delete map[key]; },
  };
  const session = newSession('test', 'id:123', [position]);
  const m = legalAttempt(FEN, before.best);
  session.progress[position.id] = applyAttempt({ ...blankProgress(), hints: 1 }, m, gradeAttempt(position, m, before));
  session.revision++;
  assert.ok((await writeRetry(session, area)).ok);
  await cleanupGameCache(area);
  assert.equal(map.game_123, undefined);
  const [resumed] = await readRetries('id:123', area);
  assert.equal(resumed.queue[0].fen, FEN);
  assert.equal(summarize(resumed).assisted, 1);
  assert.equal(summarize(resumed).independent, 0);
  assert.equal((await writeRetry(session, area)).error, 'changed-in-another-tab');
  area.set = async () => { throw Error('QUOTA_BYTES quota exceeded'); };
  assert.equal((await writeRetry({ ...session, revision: 2 }, area)).quota, true);
  assert.ok(isPersistentKey(retryStorageKey('id:123')));
  assert.ok(map['adinalysis_persist_retry_id%3A123']);
  assert.equal((await readRetries('id:123', area))[0].revision, 1);
});

test('storage merges separate sessions and can retry a failed write without lowering its revision', async () => {
  const map = {};
  const area = {
    get: async key => structuredClone({ [key]: map[key] }),
    set: async items => { Object.assign(map, structuredClone(items)); },
  };
  const a = { ...newSession('a', 'id:91', [position]), revision: 1 };
  const b = { ...newSession('b', 'id:91', [position]), revision: 1 };
  assert.ok((await writeRetry(a, area, 0)).ok);
  assert.ok((await writeRetry(b, area, 0)).ok);
  assert.ok((await writeRetry({ ...a, revision: 3 }, area, 1)).ok);
  assert.equal((await writeRetry({ ...a, revision: 2 }, area, 1)).error, 'changed-in-another-tab');
  assert.deepEqual((await readRetries('id:91', area)).map(s => [s.id, s.revision]), [['a', 3], ['b', 1]]);
});
