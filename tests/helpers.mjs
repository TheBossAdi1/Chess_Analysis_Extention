import { Chess } from '../lib/chess.js';
import { playUci, moveFromUci } from '../tactics.js';

// Build evaluation packs shaped like offscreen.js `pack()` output, from
// explicit engine data. Tests use real board positions and legal PVs, so the
// explanation pipeline is exercised without a Stockfish process.
export function pack(fen, opts = {}) {
  const {
    win = 50, mate = null, pv = [], best2 = null,
    secondWin = null, text = null, bestText = null, best2Text = null,
    lines = true,
  } = opts;
  const chess = new Chess(fen);
  const pvSans = [];
  for (const uci of pv) {
    const m = playUci(chess, uci);
    if (!m) break;
    pvSans.push(m.san);
  }
  let best2San = null;
  if (best2) {
    try { best2San = moveFromUci(fen, best2)?.san || null; } catch { best2San = null; }
  }
  const evalText = text ?? (mate != null
    ? `${mate > 0 ? '+' : '-'}M${Math.abs(mate)}`
    : (win >= 50 ? '+' : '') + ((win - 50) / 12.5).toFixed(2));
  const out = {
    win, mate, cp: mate == null ? Math.round((win - 50) * 12) : null,
    text: evalText,
    best: pv[0] || null, bestSan: pvSans[0] || null,
    best2, best2San, bestText: bestText ?? evalText, best2Text,
    secondWin, pv, pvSans,
  };
  if (lines) {
    out.lines = [
      { win, mate, cp: out.cp, text: evalText, pv },
      ...(best2 ? [{ win: secondWin, mate: null, cp: null, text: best2Text, pv: [best2] }] : []),
    ];
  }
  return out;
}

export function sanOf(fen, uci) {
  return moveFromUci(fen, uci)?.san || null;
}
