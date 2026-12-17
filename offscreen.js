// Offscreen document: runs Stockfish away from the page (chess.com's CSP
// wouldn't allow wasm-unsafe-eval inside the content script) and ships finished
// marks back to the tab that asked for them.
//
// The engine setup mirrors WintrChess exactly: Stockfish 17 lite, one fixed
// depth (17) and 2 MultiPV lines for *every* position. The pool still
// parallelises across positions, and each search starts from a cleared hash
// (see engine.js), so the result is deterministic.
//
// Cancellation: the content script sends `analyze-cancel` when the user
// switches games. The running session is stopped (engines get UCI `stop`,
// which resolves their current searches with the lines they have), its pool
// is disposed, and nothing further is sent for it. A new `analyze-run`
// arriving mid-analysis also aborts the old one instead of queueing behind
// a game nobody is looking at anymore.
//
// `engine: 'sf17-wintr5'` tags the payload shape (evals carry the top-2
// best-move UCIs/SANs and PV SANs for the board arrows + move inspector);
// the content script refuses older caches.

import { Chess } from './lib/chess.js';
import { EnginePool, poolSize, linesToEval, terminalEval } from './engine.js';
import { CLASSES, classify, accuracy } from './classify.js';

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

// Convert a UCI principal variation to SANs from `fen`, stopping at the
// first move chess.js won't play. The content script has no chess engine,
// so SAN conversion for the inspector has to happen here.
function sanLine(fen, pv) {
  if (!fen || !pv || !pv.length) return [];
  const c = new Chess(fen);
  const out = [];
  for (const uci of pv.slice(0, 6)) {
    try {
      const m = c.move({
        from: String(uci).slice(0, 2),
        to: String(uci).slice(2, 4),
        promotion: uci[4] || undefined,
      });
      if (!m) break;
      out.push(m.san);
    } catch (_) {
      break;
    }
  }
  return out;
}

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

async function run({ tabId, pgn, depth = 17 }, session) {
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
    // `best`/`best2` ride along for the board arrows; `bestSan`/`best2San`/
    // `pvSans` (plus each line's eval text) feed the move inspector strip.
    evals: evals.map((e, i) => {
      if (!e) return null;
      const topLine = e.lines && e.lines[0];
      const secondLine = e.lines && e.lines[1];
      const topSans = sanLine(fens[i], e.pv || (topLine && topLine.pv));
      const secondSans = secondLine ? sanLine(fens[i], secondLine.pv) : [];
      return {
        win: e.win, text: e.text, cp: e.cp ?? null, mate: e.mate ?? null,
        best: e.best || null,
        best2: secondLine && secondLine.pv ? secondLine.pv[0] : null,
        bestSan: topSans[0] || null,
        best2San: secondSans[0] || null,
        bestText: topLine ? topLine.text : e.text,
        best2Text: secondLine ? secondLine.text : null,
        pv: e.pv || null,
        pvSans: topSans,
      };
    }),
    labels: CLASSES,
    accuracy: { w: accOf('w'), b: accOf('b') },
    result: (pgn.match(/\[Result "([^"]*)"\]/) || [])[1] || '*',
    depth: finalDepth,
    engine: 'sf17-wintr5',
  });
}
