import { legalAttempt } from './training.js';

const sign = color => color === 'w' ? 1 : -1;
const probability = (e, color) => color === 'w' ? e.win : 100 - e.win;
const mateOutcome = (e, color) => e?.mate ? Math.sign(e.mate * sign(color)) : 0;
const accepted = new Set(['best', 'equal', 'improvement']);

export function knownAttempt(position, move, nodePack) {
  const { before, original, after } = position;
  if (move.lan === original.uci) return after;
  // Use only an actual score, never the truncated SAN/one-move recommendation alone.
  const multi = before.contLines?.find(l => l.pv?.[0] === move.lan);
  if (Number.isFinite(multi?.win)) return multi;
  if (move.lan === before.best) return before;
  // Legacy secondWin lacks mate/cp provenance; search instead.
  return Number.isFinite(nodePack?.win) ? nodePack : null;
}

export function gradeAttempt(position, move, attempt) {
  const { before, after, color, original } = position;
  if (![before, after, attempt].every(e => Number.isFinite(e?.win))) return null;
  const p = probability(attempt, color), best = probability(before, color), played = probability(after, color);
  const win = mateOutcome(attempt, color), ref = mateOutcome(before, color), old = mateOutcome(after, color);
  const cpGap = Number.isFinite(before.cp) && Number.isFinite(attempt.cp)
    ? (before.cp - attempt.cp) * sign(color) : Infinity;
  const gain = p - played;
  let kind;
  if (move.lan === original.uci) kind = 'incorrect';
  else if (move.lan === before.best) kind = 'best';
  else if (win < ref || (ref === 1 && win !== 1)) kind = 'incorrect';
  else if (win === 1 || (old === -1 && win !== -1 && best - p <= 5)) kind = 'equal';
  else if (ref === -1) {
    // Both lines lose by force. Do not equate any two losing moves.
    kind = Math.abs(attempt.mate) >= Math.abs(before.mate) ? 'equal' : 'incorrect';
  } else if (gain > 0 && best - p <= 2 && cpGap <= 45) kind = 'equal';
  else if (gain >= 4 && best - p <= 6 && (cpGap <= 100 || old === -1)) kind = 'improvement';
  else if (gain > 0) kind = 'insufficient';
  else kind = 'incorrect';
  return { kind, accepted: accepted.has(kind), gain, attempt };
}

export function acceptableAlternatives(position) {
  return (position.before.contLines || []).slice(1).flatMap(line => {
    const move = legalAttempt(position.fen, line.pv?.[0]);
    return move && gradeAttempt(position, move, line)?.accepted ? [{ move, score: line.text }] : [];
  });
}

export function matchesAttempt(job, reply) {
  return reply?.training === true && reply.type === 'variation-done' && reply.id === job.id &&
    reply.fen === job.p.fen && reply.uci === job.move.lan && reply.after === job.move.after &&
    reply.depth === job.p.config.depth && Number.isFinite(reply.score?.win);
}
