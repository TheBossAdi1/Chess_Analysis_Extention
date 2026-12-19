// Interactive engine continuations.
//
// Pure helpers shared by the move inspector and the playback controller in
// content.js: every principal variation shown to the user (or played on the
// Chess.com board) is replayed with chess.js first, so the UI can only ever
// offer moves that are legal from the exact position they are played from.
// Nothing here talks to the engine, the DOM or the extension runtime.

import { Chess } from './lib/chess.js';

const uciOf = (m) => m.from + m.to + (m.promotion || '');

// Some board adapters emit an en-passant target even when no legal
// en-passant capture exists. chess.js canonicalizes that field.
export function canonicalFen(fen) {
  if (typeof fen !== 'string' || fen.trim().split(/\s+/).length !== 6) return null;
  try { return new Chess(fen).fen(); } catch { return null; }
}

/**
 * @typedef {Object} ReplayedMove
 * @property {string} san
 * @property {string} uci
 * @property {string} from
 * @property {string} to
 * @property {string|null} promotion
 * @property {'w'|'b'} color
 * @property {string|null} captured
 * @property {boolean} check
 * @property {string} after
 */

/**
 * @typedef {Object} ReplayResult
 * @property {ReplayedMove[]} moves
 * @property {boolean} complete
 * @property {'mate'|'stalemate'|'draw'|null} terminal
 * @property {'bad-input'|'bad-fen'|'illegal'|'terminal'|null} error
 * @property {string|null} finalFen
 */

// Replay a UCI principal variation from `fen`, validating every move.
// Stops at the first illegal move and never continues past a terminal
// position, so callers can safely play the result move by move.
/**
 * @param {string} fen
 * @param {string[]} uci
 * @returns {ReplayResult}
 */
export function replayLine(fen, uci) {
  const out = { moves: [], complete: false, terminal: null, error: null, finalFen: null };
  if (!fen || !Array.isArray(uci)) { out.error = 'bad-input'; return out; }
  let game;
  try { game = new Chess(fen); } catch { out.error = 'bad-fen'; return out; }
  for (const raw of uci) {
    // A continuation never plays on after mate, stalemate or a draw.
    if (game.isGameOver()) { out.error = 'terminal'; break; }
    if (typeof raw !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(raw)) {
      out.error = 'illegal';
      break;
    }
    let move = null;
    try {
      move = game.move({ from: raw.slice(0, 2), to: raw.slice(2, 4), promotion: raw[4] || undefined });
    } catch { move = null; }
    if (!move || uciOf(move) !== raw || move.captured === 'k') { out.error = 'illegal'; break; }
    out.moves.push({
      san: move.san, uci: uciOf(move), from: move.from, to: move.to,
      promotion: move.promotion || null, color: move.color,
      captured: move.captured || null,
      check: /[+#]$/.test(move.san),
      after: game.fen(),
    });
  }
  out.complete = !out.error && out.moves.length === uci.length;
  if (game.isCheckmate()) out.terminal = 'mate';
  else if (game.isGameOver()) out.terminal = game.isStalemate() ? 'stalemate' : 'draw';
  out.finalFen = game.fen();
  return out;
}

// "24. Re1 Qd7 25. Nf3 Rad8" — SAN tokens with move numbers derived from the
// position the line starts from, so black-to-move starts render as "24...".
export function formatTokens(fen, moves) {
  const fields = (fen || '').split(' ');
  let n = Number(fields[5]) || 1;
  let white = fields[1] !== 'b';
  return (moves || []).map((m, i) => {
    const token = { i, n, white, san: m.san, uci: m.uci, label: white ? `${n}.` : `${n}...` };
    if (!white) n += 1;
    white = !white;
    return token;
  });
}

// Engine lines from a stored evaluation pack. `contLines` carries every
// MultiPV line with its full principal variation (v0.11.1+ packs); older
// caches only kept the top line's short PV, which is still offered as-is.
// A line with no legal replayed move is dropped — lines are never invented.
export function packLines(fen, pack, { maxLines = 3 } = {}) {
  if (!fen || !pack) return [];
  const out = [];
  const add = (ev, uci, rank) => {
    if (out.length >= maxLines) return;
    const replay = replayLine(fen, Array.isArray(uci) ? uci : []);
    if (!replay.moves.length) return;
    out.push({
      rank,
      text: ev?.text ?? null, mate: ev?.mate ?? null, win: ev?.win ?? null, cp: ev?.cp ?? null,
      uci: replay.moves.map((m) => m.uci), san: replay.moves.map((m) => m.san),
      moves: replay.moves, complete: replay.complete, terminal: replay.terminal,
      finalFen: replay.finalFen,
    });
  };
  const stored = Array.isArray(pack.contLines) ? pack.contLines : null;
  if (stored && stored.length) stored.slice(0, maxLines).forEach((l, i) => add(l, l?.pv, l?.rank ?? i + 1));
  if (!out.length) add(pack, pack.pv, 1);
  return out;
}

// Where a continuation starts, as a ReviewTree node.
//   best        → the position before the explained move (its parent edge)
//   consequence → the position after the inferior move (opponent to reply)
//   here        → the position currently displayed
export function originFor(edge, current, kind) {
  if (kind === 'consequence') return edge || current || null;
  if (kind === 'best') return edge ? (edge.parent || null) : null;
  return current || null;
}
