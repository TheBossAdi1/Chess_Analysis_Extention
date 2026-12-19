import { Chess } from './lib/chess.js';
import { canonicalFen } from './continuation.js';

export const RETRY_CLASSES = ['inaccuracy', 'mistake', 'blunder', 'miss'];
export const RETRY_SCHEMA = 1;
export const MAX_ATTEMPTS = 40;
export const engineConfig = depth => ({ engine: 'sf17-wintr5', depth, multipv: 2 });
export const reviewRoute = path => /^\/(?:analysis(?:\/|$)|game\/(?:(?:live|daily)\/)?\d+(?:\/|$))/.test(path);

export function legalAttempt(fen, uci) {
  if (typeof uci !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return null;
  try {
    const board = new Chess(fen);
    if (board.isGameOver()) return null;
    const m = board.move(uci);
    return m.captured !== 'k' && m.lan === uci ? m : null;
  } catch { return null; }
}

function compactEval(e) {
  if (!e || !Number.isFinite(e.win)) return null;
  const { win, text, cp, mate, best, best2, bestSan, best2San, bestText, best2Text, secondWin } = e;
  const clip = pv => Array.isArray(pv) ? pv.slice(0, 24) : null;
  return { win, text, cp, mate, best, best2, bestSan, best2San, bestText, best2Text, secondWin,
    pv: clip(e.pv), pvSans: clip(e.pvSans),
    contLines: e.contLines?.slice(0, 2).map(l => ({ ...l, pv: clip(l.pv) })) };
}

/** Snapshot an eligible edge without changing the report or retaining its tree. */
export function retryPosition(node, depth) {
  if (!node?.parent || !RETRY_CLASSES.includes(node.mark?.cls)) return null;
  const fen = node.parent.fen;
  const before = compactEval(node.before || node.parent.evaluation);
  const after = compactEval(node.evaluation);
  const original = legalAttempt(fen, node.uci);
  if (!original || original.after !== node.fen || !after || !before ||
      before.best === original.lan || !legalAttempt(fen, before.best)) return null;
  const { cls, loss, captured, san, color } = node.mark;
  const phase = fen.split(' ')[0].replace(/[^nbrqNBRQ]/g, '').length <= 4 ? 'endgame'
    : Number(fen.split(' ')[5]) <= 10 ? 'opening' : 'middlegame';
  return { id: `${fen}|${original.lan}`, fen, ply: node.ply, main: node.main, phase, color: original.color,
    original: { cls, loss, captured, san, color, uci: original.lan, after: original.after },
    before, after, config: engineConfig(depth) };
}

/** Ignore clocks for deduplication, but retain them for native verification. */
export function buildQueue(positions, { color, classes = RETRY_CLASSES, phase, order = 'largest', random = Math.random } = {}) {
  const picked = positions.filter(p => p && (!color || p.color === color) && classes.includes(p.original.cls) &&
    (!phase || phase === p.phase));
  picked.sort(order === 'chronological' ? (a, b) => a.ply - b.ply
    : (a, b) => (b.original.loss || 0) - (a.original.loss || 0) || a.ply - b.ply);
  const seen = new Set();
  const unique = picked.filter(p => {
    const key = p.fen.split(' ').slice(0, 4).join(' ');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (order === 'random') for (let i = unique.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [unique[i], unique[j]] = [unique[j], unique[i]];
  }
  return unique;
}

export function newSession(id, game, queue, now = Date.now()) {
  return { schema: RETRY_SCHEMA, id, game, queue, index: 0, progress: {}, revision: 0,
    createdAt: now, updatedAt: now, status: 'active' };
}

export function nativeAttempt(position, anchor, snapshot) {
  if (!anchor || anchor.fen !== position.fen || snapshot?.node?.parent !== anchor) return null;
  const move = legalAttempt(position.fen, snapshot.node.uci);
  return move && canonicalFen(snapshot.fen) === move.after &&
    (!snapshot.board || snapshot.board === move.after.split(' ')[0]) ? move : null;
}

export const blankProgress = () => ({ attempts: [], hints: 0, revealed: false, status: 'pending', lastAttemptAt: null });
export function applyAttempt(progress, move, score, now = Date.now()) {
  const assistance = progress.hints > 0 || progress.revealed || progress.seenAnswer;
  return { ...progress, attempts: [...progress.attempts, {
    uci: move.lan, san: move.san, result: score.kind, score: score.attempt?.text ?? null, at: now,
  }].slice(0, MAX_ATTEMPTS), lastAttemptAt: now,
    status: !score.accepted || progress.status === 'solved' ? progress.status
      : progress.revealed ? 'revealed' : assistance ? 'assisted' : 'solved' };
}

export function summarize(session) {
  const rows = session.queue.map(p => session.progress[p.id] || blankProgress());
  const count = status => rows.filter(r => r.status === status).length;
  const total = rows.length, tried = rows.filter(r => r.attempts.length);
  const complete = count('solved') + count('assisted') + count('revealed') + count('skipped');
  return { total, independent: count('solved'), assisted: count('assisted'),
    revealed: rows.filter(r => r.revealed).length, skipped: count('skipped'),
    first: tried.length ? tried.filter(r => ['best', 'equal', 'improvement'].includes(r.attempts[0].result)).length / tried.length : 0,
    completion: total ? complete / total : 0,
    avg: total ? rows.reduce((sum, r) => sum + r.attempts.length, 0) / total : 0 };
}

export const unsuccessful = (session) => session.queue.filter(p =>
  !['solved', 'assisted'].includes(session.progress[p.id]?.status));

export function boardSquares(flipped) {
  const squares = Array.from({ length: 64 }, (_, i) => `${'abcdefgh'[i % 8]}${8 - Math.floor(i / 8)}`);
  return flipped ? squares.reverse() : squares;
}
