import { legalAttempt } from './training.js';
import { explainMove } from './explain.js';
import { packLines, formatTokens } from './continuation.js';
import { buildContext, detectFork, captureGain, ownHanging, replyInfo } from './tactics.js';

const PIECE = { p: 'pawn', r: 'rook', n: 'knight', b: 'bishop', q: 'queen', k: 'king' };
const CLUES = [
  [/mate|back rank/i, 'Check whether you can force the opposing king into trouble.'],
  [/fork|pin|skewer|deflect|defender|decoy|trapped|material|pawn/i, 'Look for a tactical weakness or an undefended piece.'],
  [/castl|king safety/i, 'Think about how to improve king safety.'],
  [/center|develop/i, 'Consider development and control of the center.'],
  [/file|rook|outpost|mobility/i, 'Look for a better square or a more active piece.'],
];

export function answerEvidence(position) {
  const move = legalAttempt(position.fen, position.before.best);
  const original = explainMove({ fen: position.fen, mark: position.original,
    before: position.before, after: position.after });
  return { move, original, improvement: original?.alt?.uci === move?.lan ? original.alt : null };
}

export function retryHint(evidence, level) {
  const { move, improvement } = evidence;
  if (!move) return { text: 'No verified engine clue is available.' };
  if (level === 1) return { text: CLUES.find(([regex]) => improvement?.tags.some(t => regex.test(t)))?.[1] ||
    'No specific concept was verified. Compare forcing moves and check your opponent’s best reply.' };
  if (level === 2) return { text: `Consider a move with your ${PIECE[move.piece]}.` };
  // Highlight the source only, not the complete move or its destination.
  return { text: `Focus on the piece on ${move.from}.`, square: move.from };
}

export function attemptConcept(position, move, score, accepted) {
  const ctx = buildContext(position.fen, move, position.before, score);
  if (!ctx) return '';
  if (!accepted) {
    const reply = replyInfo(ctx);
    if (reply?.capture?.gain > 0 && ownHanging(ctx).some(p => p.fresh && p.square === reply.capture.square))
      return 'The engine reply can win a piece you left exposed.';
    if (score.mate && (position.color === 'w' ? score.mate < 0 : score.mate > 0))
      return 'The engine sees a forced mate against your side.';
    return '';
  }
  if (move.san.endsWith('#')) return 'Your move delivers checkmate.';
  if (detectFork(ctx)) return 'Your move forks multiple targets.';
  if ((captureGain(ctx)?.gain ?? 0) >= 2) return 'Your move wins material in the exchange.';
  return '';
}

export function numberedLine(position) {
  const best = packLines(position.fen, position.before).find(l => l.uci[0] === position.before.best);
  return best ? formatTokens(position.fen, best.moves)
    .map(t => `${t.white || t.i === 0 ? t.label + ' ' : ''}${t.san}`).join(' ') : '';
}
