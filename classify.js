// Move classification, v1: a centipawn ladder.
//
 // The cost of a move is how much the eval dropped for the player who made it,
 // in centipawns (a mate counts as a very large drop). Simple and transparent,
 // and it needs only the engine's top line — no second line, no win% yet.

 export const CLASSES = {
   best:       { label: 'Best',       sym: '★',  color: '#81b64c' },
   good:       { label: 'Good',       sym: '+',  color: '#95b776' },
   inaccuracy: { label: 'Inaccuracy', sym: '?!', color: '#f7c631' },
   mistake:    { label: 'Mistake',    sym: '?',  color: '#ffa459' },
   blunder:    { label: 'Blunder',    sym: '??', color: '#fa412d' },
 };

 const BANDS = [
   [15, 'best'],
   [40, 'good'],
   [80, 'inaccuracy'],
   [150, 'mistake'],
   [Infinity, 'blunder'],
 ];

 // Engine mate scores carry no cp (the PV is mate, not material). Grade them
 // as a position of ±10 pawns so the ladder stays total-ordered.
 const cpOf = (e) =>
   e && e.cp != null ? e.cp : e && e.mate ? (e.mate > 0 ? 10000 : -10000) : null;

 // Centipawns lost by the mover: the eval change seen from White, re-signed
 // for whoever just played.
 function cpLossOf(moves, evals, i) {
   const a = cpOf(evals[i]);
   const b = cpOf(evals[i + 1]);
   if (a == null || b == null) return null;
   const d = b - a;
   const loss = moves[i].color === 'w' ? -d : d;
   return Math.max(0, loss); // v1 doesn't reward gains, only punish drops
 }

 export function classify(moves, evals, i) {
   const mv = moves[i];
   const raw = cpLossOf(moves, evals, i);
   const cpLoss = raw == null ? 0 : raw;

   let cls = 'blunder';
   for (const [cap, c] of BANDS) {
     if (cpLoss < cap) { cls = c; break; }
   }

   const acc = Math.max(0, Math.min(100, 100 - cpLoss * 0.4));

   return {
     cls,
     cpLoss: Math.round(cpLoss * 10) / 10,
     acc: Math.round(acc * 10) / 10,
     to: mv.to,
     from: mv.from,
     piece: mv.piece,
     captured: mv.captured || null,
   };
 }

 // Per-game accuracy from per-move accuracies: average of the arithmetic and
 // harmonic means, so one blunder dents the rating instead of sinking it.
 export function accuracy(accs) {
   const list = (accs || []).filter((a) => typeof a === 'number' && Number.isFinite(a));
   if (!list.length) return null;
   const mean = list.reduce((x, y) => x + y, 0) / list.length;
   const harmonic = list.length / list.reduce((x, y) => x + 1 / Math.max(y, 1), 0);
   return (mean + harmonic) / 2;
 }