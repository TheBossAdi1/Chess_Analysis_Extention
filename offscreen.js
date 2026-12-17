// Offscreen document: runs Stockfish away from the page (chess.com's CSP
// wouldn't allow wasm-unsafe-eval inside the content script), classifies every
// move against the engine's lines, and ships the finished report back to the
// tab that asked for it.

import { Chess } from './lib/chess.js';
import { EnginePool, poolSize, linesToEval, terminalEval } from './engine.js';
import { CLASSES, classify, accuracy } from './classify.js';

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

// Keep the promise: an analysis that starts before the book arrives must
// wait for it instead of silently grading every move as non-book.
const openingsReady = fetch('openings.json')
  .then((r) => r.json())
  .catch(() => null);
let openings = null;
openingsReady.then((o) => { openings = o; });

let busy = false;

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'analyze-run') return;
  if (busy) return; // one analysis at a time; the later one is the user's problem
  busy = true;
  run(msg)
    .catch((err) => {
      console.error('[ccr] analysis', err);
      send({
        type: 'analysis-error',
        tabId: msg.tabId,
        pgn: msg.pgn,
        message: String((err && err.message) || err),
      });
    })
    .finally(() => { busy = false; });
});

async function run({ tabId, pgn, depth = 14 }) {
  if (!pgn) {
    send({ type: 'analysis-error', tabId, pgn, message: 'No PGN' });
    return;
  }

  const chess = new Chess();
  chess.loadPgn(pgn);
  const moves = chess.history({ verbose: true });
  if (!moves.length) {
    send({ type: 'analysis-error', tabId, pgn, message: 'No moves in PGN' });
    return;
  }

  await openingsReady; // `openings` is set by the .then above, before this resolves

  const finalDepth = Math.max(1, depth | 0);

  // evals[0] is the starting position, evals[i] the position after move i.
  const fens = [moves[0].before, ...moves.map((m) => m.after)];
  const evals = new Array(fens.length);
  const queue = [];

  // Mate / stalemate positions need no search.
  for (let i = 0; i < fens.length; i++) {
    const term = terminalEval(new Chess(fens[i]));
    if (term) evals[i] = term;
    else queue.push(i);
  }

  send({ type: 'analysis-progress', tabId, pgn, done: 0, total: queue.length });

  let done = 0;
  const pool = new EnginePool(poolSize(6), 16);

  try {
    await pool.map(queue, async (engine, i) => {
      const c = new Chess(fens[i]);
      const lines = await engine.analyse(fens[i], { depth: finalDepth, multipv: 2 });
      evals[i] = linesToEval(lines, c.turn()) || { win: 50, cp: 0, text: '0.0' };
      done++;
      if (done % 3 === 0 || done === queue.length) {
        send({ type: 'analysis-progress', tabId, pgn, done, total: queue.length });
      }
    });
  } finally {
    pool.dispose();
  }

  // Classify sequentially: the "miss" rule looks at the previous mark.
  const marks = [];
  for (let i = 0; i < moves.length; i++) {
    const mark = classify(moves, evals, i, openings, marks);
    mark.san = moves[i].san;
    mark.color = moves[i].color;
    mark.uci = moves[i].from + moves[i].to + (moves[i].promotion || '');
    marks.push(mark);
  }

  const accOf = (color) =>
    accuracy(marks.filter((_, i) => moves[i].color === color).map((m) => m.acc));

  send({
    type: 'analysis-done',
    tabId,
    pgn,
    marks,
    labels: CLASSES,
    accuracy: { w: accOf('w'), b: accOf('b') },
    evals: evals.map((e) => {
      if (!e) return null;
      const topLine = e.lines && e.lines[0];
      return {
        win: e.win, text: e.text, cp: e.cp ?? null, mate: e.mate ?? null,
        best: e.best || null,
        pv: e.pv || null,
      };
    }),
    result: (pgn.match(/\[Result "([^"]*)"\]/) || [])[1] || '*',
    depth: finalDepth,
    engine: 'sf17-d14',
  });
}