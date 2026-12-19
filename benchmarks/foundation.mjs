// Usage: git archive v0.11.1 | tar -x -C /path/to/baseline
//        node benchmarks/foundation.mjs /path/to/baseline
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Chess } from '../lib/chess.js';
import { pack } from '../tests/helpers.mjs';

const opera = [
  'e4', 'e5', 'Nf3', 'd6', 'd4', 'Bg4', 'dxe5', 'Bxf3', 'Qxf3', 'dxe5',
  'Bc4', 'Nf6', 'Qb3', 'Qe7', 'Nc3', 'c6', 'Bg5', 'b5', 'Nxb5', 'cxb5',
  'Bxb5+', 'Nbd7', 'O-O-O', 'Rd8', 'Rxd7', 'Rxd7', 'Rd1', 'Qe6',
  'Bxd7+', 'Nxd7', 'Qb8+', 'Nxb8', 'Rd8#',
];

function positions(moves) {
  const fens = [moves[0].before, ...moves.map(m => m.after)];
  return fens.map((fen, i) => {
    const board = new Chess(fen);
    const options = board.moves({ verbose: true });
    const alternate = options.find(m => m.lan !== moves[i]?.lan);
    const continuation = moves.slice(i, i + 6).map(m => m.lan);
    const forcedBad = i % 5 === 2 && alternate;
    const pv = forcedBad ? [alternate.lan] : continuation;
    return pack(fen, { win: 32 + (i * 13) % 46, pv,
      best2: options.find(m => m.lan !== pv[0])?.lan, secondWin: 50 });
  });
}

function inputs() {
  const board = new Chess();
  const moves = opera.map(san => board.move(san));
  const evals = positions(moves);
  const explanations = moves.map((move, i) => ({
    fen: move.before, uci: move.lan,
    mark: { ...move, cls: i % 5 === 2 ? 'mistake' : 'best', loss: i % 5 === 2 ? 18 : 0 },
    before: evals[i], after: evals[i + 1],
  }));
  return { explanations, corpus: [{ moves, evals }] };
}

function regressionGames(corpus) {
  let seed = 26194;
  for (let game = 0; game < 10; game++) {
    const board = new Chess();
    const moves = [];
    for (let i = 0; i < 50 && !board.isGameOver(); i++) {
      const legal = board.moves();
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      moves.push(board.move(legal[seed % legal.length]));
    }
    corpus.push({ moves, evals: positions(moves) });
  }
}

async function worker(root, mode) {
  const load = name => import(pathToFileURL(resolve(root, name)).href);
  const { explainMove } = await load('explain.js');
  const { classify, accuracy } = await load('classify.js');
  const { explanations, corpus } = inputs();
  const times = [];
  const output = explanations.map(input => {
    const start = performance.now();
    const result = explainMove(input);
    times.push(performance.now() - start);
    return result;
  });
  if (mode === 'regression') regressionGames(corpus);
  const grades = corpus.map(({ moves, evals }) => {
    const marks = [];
    for (let i = 0; i < moves.length; i++) marks.push(classify(moves, evals, i, null, marks));
    return { marks, accuracy: ['w', 'b'].map(color =>
      accuracy(marks.filter((_, i) => moves[i].color === color).map(m => m.acc))) };
  });
  console.log(JSON.stringify({ times, output, grades }));
}

const [baseline, workerRoot, mode] = process.argv.slice(2);
if (baseline === '--worker') {
  await worker(workerRoot, mode);
} else {
  assert.ok(baseline, 'Pass the directory containing the extracted v0.11.1 baseline');
  const current = fileURLToPath(new URL('../', import.meta.url));
  const run = (root, mode = 'timing') => {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--worker', root, mode],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const before = [], after = [];
  for (let i = 0; i < 7; i++) {
    const pair = i % 2 ? [[current, after], [baseline, before]] : [[baseline, before], [current, after]];
    for (const [root, dest] of pair) dest.push(run(root));
    assert.deepEqual(after[i].output, before[i].output);
  }
  const q = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
  for (const [label, trials] of [['v0.11.1', before], ['candidate', after]]) {
    const totals = trials.map(({ times }) => times.reduce((a, b) => a + b, 0));
    const plies = trials.flatMap(({ times }) => times);
    console.log(`${label}: median review ${q(totals, .5).toFixed(1)} ms, ` +
      `median ply ${q(plies, .5).toFixed(1)} ms, p95 ply ${q(plies, .95).toFixed(1)} ms`);
  }
  const ref = run(baseline, 'regression');
  const candidate = run(current, 'regression');
  assert.deepEqual(candidate.grades, ref.grades);
  console.log(`Identical Opera explanations and ${ref.grades.reduce((n, game) => n + game.marks.length, 0)} grades; both sides’ accuracy also identical.`);
}
