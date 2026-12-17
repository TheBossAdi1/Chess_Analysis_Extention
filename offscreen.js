// Offscreen document: runs Stockfish away from the page (chess.com's CSP
// wouldn't allow wasm-unsafe-eval inside the content script), classifies every
// move against the engine's lines, and ships the finished report back to the
// tab that asked for it.
//
// v0.6.0: adds cancellation + supersession. The content script sends
// `analyze-cancel` when the user switches games. The running session is
// stopped (engines get UCI `stop`), its pool is disposed, and nothing further
// is sent for it. A new `analyze-run` arriving mid-analysis also aborts the
// old one instead of queueing behind a game nobody is looking at anymore.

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

// One analysis at a time. `active` is the running session object shared with
// run(): { tabId, pgn, cancelled, pool }.
let active = null;
let queued = null;
let running = false;

function abortActive() {
  if (!active) return;
  active.cancelled = true;
  if (active.pool) active.pool.stopAll();
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;

  if (msg.type === 'analyze-cancel') {
    // Only cancel the game the tab asked to cancel (or any, if unspecified).
    if (!msg.pgn || (active && active.pgn === msg.pgn)) abortActive();
    return;
  }

  if (msg.type !== 'analyze-run') return;
  if (running) {
    // A new request supersedes whatever is running: stop it now and take
    // the new game next, rather than finishing a stale analysis first.
    if (active && active.pgn === msg.pgn) return; // already analysing this
    queued = msg;
    abortActive();
    return;
  }
  start(msg);
});

function start(msg) {
  running = true;
  const session = { tabId: msg.tabId, pgn: msg.pgn, cancelled: false, pool: null };
  active = session;
  run(msg, session)
    .catch((err) => {
      if (session.cancelled) return;
      console.error('[ccr] analysis', err);
      send({
        type: 'analysis-error',
        tabId: msg.tabId,
        pgn: msg.pgn,
        message: String((err && err.message) || err),
      });
    })
    .finally(() => {
      running = false;
      if (active === session) active = null;
      if (queued) {
        const next = queued;
        queued = null;
        start(next);
      }
    });
}

async function run({ tabId, pgn, depth = 14 }, session) {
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
  if (session.cancelled) return;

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
  session.pool = pool;

  try {
    await pool.map(queue, async (engine, i) => {
      if (session.cancelled) return;
      const c = new Chess(fens[i]);
      const lines = await engine.analyse(fens[i], { depth: finalDepth, multipv: 2 });
      if (session.cancelled) return;
      evals[i] = linesToEval(lines, c.turn()) || { win: 50, cp: 0, text: '0.0' };
      done++;
      if (done % 3 === 0 || done === queue.length) {
        send({ type: 'analysis-progress', tabId, pgn, done, total: queue.length });
      }
    });
  } finally {
    pool.dispose();
    session.pool = null;
  }

  if (session.cancelled) return; // superseded: say nothing more about this game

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