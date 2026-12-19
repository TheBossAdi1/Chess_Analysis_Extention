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
import { EnginePool, poolSize, linesToEval, toEval, terminalEval } from './engine.js';
import { CLASSES, classify, accuracy } from './classify.js';

const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

// Convert a UCI principal variation to SANs from `fen`, stopping at the
// first move chess.js won't play. The content script has no chess engine,
// so SAN conversion for the inspector has to happen here. The top-level
// pack fields keep their historical 6-move display cap; full continuation
// SAN is computed only when needed in the inspector.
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
const branches = new Map();
const contSessions = new Map();
const trainingSessions = new Map();
const positions = new Map();
// On-demand continuation searches (never part of the full-game review):
// `${depth}:${count}:${fen}` -> { lines }, plus one cancellable session per tab.
const continuations = new Map();
const sessionsFor = (msg) => msg.training ? trainingSessions : msg.continuation ? contSessions : branches;

function remember(key, value) {
  if (positions.size >= 512) positions.delete(positions.keys().next().value);
  positions.set(key, value);
}

function rememberCont(key, value) {
  if (continuations.size >= 64) continuations.delete(continuations.keys().next().value);
  continuations.set(key, value);
}

function abortActive() {
  if (!active) return;
  active.cancelled = true;
  if (active.pool) active.pool.stopAll();
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;

  if (msg.type === 'variation-stop' || msg.type === 'variation-run') {
    const lane = sessionsFor(msg);
    const old = lane.get(msg.tabId);
    if (old && (old.id === msg.id || msg.type === 'variation-run')) {
      old.cancelled = true;
      old.pool?.stopAll();
      if (old.id === msg.id && msg.type === 'variation-stop') lane.delete(msg.tabId);
    }
    if (msg.type === 'variation-stop') return;
    const session = { id: msg.id, cancelled: false, continuation: !!msg.continuation };
    lane.set(msg.tabId, session);
    const runJob = msg.training ? runTraining : msg.continuation ? runContinuation : runVariation;
    runJob(msg, session).catch((err) => {
      if (session.cancelled) return;
      console.error('[AdiNalysis] variation', err);
      send({
        type: 'variation-error',
        id: msg.id,
        tabId: msg.tabId,
        continuation: !!msg.continuation,
        training: !!msg.training,
      });
    }).finally(() => {
      if (lane.get(msg.tabId) === session) lane.delete(msg.tabId);
    });
    return;
  }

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
      console.error('[AdiNalysis] analysis', err);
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

async function run({ tabId, pgn, depth = 17, payload }, session) {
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
  const report = await evaluate(moves, finalDepth, session, (done, total) =>
    send({ type: 'analysis-progress', tabId, pgn, done, total }));
  if (!report || session.cancelled) return;
  const { marks, evals } = report;

  const accOf = (color) =>
    accuracy(marks.filter((_, i) => moves[i].color === color).map((m) => m.acc));

  send({
    type: 'analysis-done',
    tabId,
    pgn,
    payload,
    marks,
    evals,
    labels: CLASSES,
    accuracy: { w: accOf('w'), b: accOf('b') },
    result: (pgn.match(/\[Result "([^"]*)"\]/) || [])[1] || '*',
    depth: finalDepth,
    engine: 'sf17-wintr5',
  });
}

async function runVariation({ tabId, id, fen, line, depth, previousLoss, before }, session) {
  await openingsReady;
  if (session.cancelled) return;
  const chess = new Chess(fen);
  const moves = line.map(uci => chess.move(uci));
  const result = await evaluate(moves, depth, session, null, previousLoss, before);
  if (session.cancelled || !result) return;
  send({ type: 'variation-done', tabId, id, fen, after: chess.fen(), ...result });
}

async function runTraining({ tabId, id, fen, uci, depth, before }, session) {
  const chess = new Chess(fen);
  if (chess.isGameOver() || !Number.isInteger(depth) || depth < 1 || depth > 25) throw Error('Invalid retry position');
  const move = chess.move(uci);
  if (move.lan !== uci || move.captured === 'k') throw Error('Illegal retry move');
  // Grade only the resulting position, using the same two-line settings as
  // the saved reference. Reuse the normal review/variation position cache.
  const result = await evaluate([move], depth, session, null, null, before, false);
  if (result && !session.cancelled) send({ type: 'variation-done', training: true, id, tabId,
    fen, uci, depth, after: move.after, score: result.evals[1] });
}
// One extra MultiPV search (up to 3 lines) for the continuation feature.
// Never runs during a full-game review — only when the user asks for more
// or deeper lines — and its result is cached per position, depth and count.
async function runContinuation({ tabId, id, fen, depth = 17, count = 3 }, session) {
  const respond = lines => send({ type: 'variation-done', continuation: true, tabId, id, fen, lines });
  if (!fen) throw new Error('No FEN');
  const finalDepth = Math.max(1, depth | 0);
  const lineCount = Math.max(1, Math.min(3, count | 0));
  const key = `${finalDepth}:${lineCount}:${fen}`;
  if (continuations.has(key)) {
    respond(continuations.get(key));
    return;
  }
  const chess = new Chess(fen);
  const turn = chess.turn();
  if (chess.isGameOver()) {
    respond([]);
    return;
  }
  const cached = positions.get(`${finalDepth}:${fen}`)?.contLines;
  if (cached?.length >= lineCount) {
    respond(cached.slice(0, lineCount));
    return;
  }
  const pool = new EnginePool(1, 16);
  session.pool = pool;
  try {
    const lines = await pool.engines[0].analyse(fen, { depth: finalDepth, multipv: lineCount });
    if (session.cancelled) return;
    if (!lines || !lines[1]) throw new Error('Stockfish returned no lines');
    const payload = contLinesOf(lines, turn);
    rememberCont(key, payload);
    respond(payload);
  } finally {
    pool.dispose();
    session.pool = null;
  }
}

// Full MultiPV lines for the continuation feature, white-relative, with the
// complete untruncated principal variations. Stored under `contLines` (not
// `lines`) on purpose: classify.js and explain.js read pack.lines with
// v0.11.0 semantics, and their behaviour must not change.
function contLinesOf(rawLines, turn) {
  if (!rawLines) return undefined;
  const out = Object.keys(rawLines)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => {
      const l = rawLines[k];
      const ev = toEval(l, turn);
      return {
        cp: ev.cp ?? null, mate: ev.mate ?? null, win: ev.win, text: ev.text,
        pv: l.pv, rank: k,
      };
    });
  return out.length ? out : undefined;
}

// Keep the exact second-line probability so a cached position can be used
// for Great/Brilliant tests without reverse-engineering the rounded display.
function pack(fen, e, rawLines, turn) {
  const second = e.lines?.[1];
  const top = sanLine(fen, e.pv);
  return {
    win: e.win, text: e.text, cp: e.cp ?? null, mate: e.mate ?? null,
    best: e.best || null, best2: second?.pv[0] || null,
    bestSan: top[0] || null, best2San: sanLine(fen, second?.pv)[0] || null,
    bestText: e.text, best2Text: second?.text ?? null, secondWin: second?.win ?? null,
    pv: e.pv || null, pvSans: top,
    contLines: contLinesOf(rawLines, turn),
  };
}

// Search nodes once per full FEN and depth. Move grading stays path-specific.
async function evaluate(moves, depth, session, progress, previousLoss, before, grade = true) {
  const fens = [moves[0].before, ...moves.map(m => m.after)];
  const key = fen => `${depth}:${fen}`;
  const values = new Map();
  // Old game caches lack secondWin; search the fork once in that case.
  if (before && 'secondWin' in before) values.set(fens[0], before);
  const queue = [];
  for (const fen of new Set(fens)) {
    if (values.has(fen)) continue;
    const cached = positions.get(key(fen));
    if (cached) values.set(fen, cached);
    else {
      const term = terminalEval(new Chess(fen));
      if (term) values.set(fen, pack(fen, term));
      else queue.push(fen);
    }
  }
  let done = 0;
  progress?.(done, queue.length);
  if (queue.length) {
    const pool = new EnginePool(Math.min(queue.length, poolSize(progress ? 6 : 2)), 16);
    session.pool = pool;
    try {
      await pool.map(queue, async (engine, fen) => {
        if (session.cancelled) return;
        const lines = await engine.analyse(fen, { depth, multipv: 2 });
        if (session.cancelled) return;
        const turn = new Chess(fen).turn();
        const evaluation = linesToEval(lines, turn);
        if (!evaluation) throw new Error('Stockfish returned no lines');
        const value = pack(fen, evaluation, lines, turn);
        values.set(fen, value);
        remember(key(fen), value);
        done++;
        if (done % 3 === 0 || done === queue.length) progress?.(done, queue.length);
      });
    } finally {
      pool.dispose();
      session.pool = null;
    }
  }
  if (session.cancelled) return null;
  const evals = fens.map(fen => values.get(fen));
  if (!grade) return { evals };
  // A branch inherits the loss on the move immediately before the fork.
  const marks = [];
  for (const [i, move] of moves.entries()) {
    const prior = i ? marks[i - 1] : previousLoss == null ? null : { loss: previousLoss };
    const mark = classify(moves, evals, i, openings, marks, {}, prior);
    marks.push({ ...mark, san: move.san, color: move.color, uci: move.lan });
  }
  return { marks, evals };
}
