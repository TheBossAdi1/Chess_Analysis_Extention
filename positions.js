import { Chess, DEFAULT_POSITION, SQUARES } from './lib/chess.js';

const placement = (fen) => fen.split(' ')[0];
const pieces = (board) => board.replaceAll('/', '').replace(/[1-8]/g, n => '.'.repeat(Number(n)));
const uciOf = m => m.from + m.to + (m.promotion || '');
const moveMatches = (node, text) => node.uci === text || node.san === text;

// Piece elements use absolute chess coordinates even on a flipped board.
// Ignore partial captures, drag ghosts and duplicate squares during animation.
export function renderedPlacement(board) {
  const cells = Array(64).fill('.');
  for (const piece of board.querySelectorAll('.piece:not(.ghost):not(.dragging)')) {
    const classes = piece.getAttribute('class');
    const type = classes.match(/\b([wb])([prnbqk])\b/);
    const square = classes.match(/\bsquare-([1-8])([1-8])\b/);
    if (!type || !square) continue;
    const i = (8 - Number(square[2])) * 8 + Number(square[1]) - 1;
    if (cells[i] !== '.') return null;
    cells[i] = type[1] === 'w' ? type[2].toUpperCase() : type[2];
  }
  if (!cells.includes('k') || !cells.includes('K')) return null;
  return cells.join('').match(/.{8}/g).map(row => row.replace(/\.+/g, s => s.length)).join('/');
}

// Infer a candidate from changed squares, then let chess.js validate it.
// Never synthesize castling rights, en passant targets or the side to move.
function transition(parent, target) {
  const own = parent.turn === 'w' ? /[A-Z]/ : /[a-z]/;
  let from, to;
  let changed = 0;
  for (let i = 0; i < 64; i++) {
    const a = parent.cells[i], b = target[i];
    if (a === b) continue;
    if (++changed > 4) return null;
    if (own.test(a) && (from == null || a.toLowerCase() === 'k')) from = i;
    if (own.test(b) && (to == null || b.toLowerCase() === 'k')) to = i;
  }
  if (from == null || to == null) return null;
  const promote = parent.cells[from].toLowerCase() === 'p' && target[to].toLowerCase() !== 'p';
  return SQUARES[from] + SQUARES[to] + (promote ? target[to].toLowerCase() : '');
}

// Nodes are edges in a game tree, not just FENs: the previous loss is an
// input to "Miss", and two paths into the same position can grade differently.
export class ReviewTree {
  constructor(pgn, marks, evals) {
    this.byBoard = new Map();
    this.nodes = [];
    const initial = pgn.match(/^\[FEN "([^"]+)"\]/m)?.[1] || DEFAULT_POSITION;
    const game = new Chess(initial);
    const root = this.add(null, game.fen(), null, true);
    root.evaluation = evals[0];
    this.main = [root];
    for (const [i, mark] of marks.entries()) {
      const move = game.move(mark.uci || mark.san);
      const node = this.add(this.main[i], move.after, move, true);
      node.mark = mark;
      node.evaluation = evals[i + 1];
      this.main.push(node);
    }
    this.current = this.main.at(-1);
  }

  add(parent, fen, move, main = false) {
    const [board, turn] = fen.split(' ');
    const node = {
      parent, fen, board, turn, cells: pieces(board), main, children: new Map(),
      ply: parent ? parent.ply + 1 : 0, uci: move && uciOf(move), san: move?.san,
    };
    if (parent) parent.children.set(node.uci, node);
    if (!this.byBoard.has(board)) this.byBoard.set(board, []);
    this.byBoard.get(board).push(node);
    this.nodes.push(node);
    return node;
  }

  child(parent, token, expected) {
    const known = parent.children.get(token) ||
      [...parent.children.values()].find(child => child.san === token);
    if (known) return !expected || expected(known.fen) ? known : null;
    let move;
    try { move = new Chess(parent.fen).move(token); } catch { return null; }
    if (!move || move.captured === 'k' || (expected && !expected(move.after))) return null;
    return parent.children.get(uciOf(move)) || this.add(parent, move.after, move);
  }

  // Some boards export the variation tree but not an active move history.
  // On a jump into an unseen line, replay those SANs once; parentheses start
  // a sibling of the preceding move. The visible board must still match.
  indexPgn(pgn) {
    const tokens = pgn.replace(/^\s*\[.*?\]\s*$/gm, '').replace(/\{[^}]*\}|;[^\n]*|\$\d+/g, ' ')
      .replace(/\d+\.+/g, ' ').match(/\(|\)|[^\s()]+/g) || [];
    const stack = [];
    let node = this.main[0];
    for (const token of tokens) {
      if (token === '(') {
        stack.push(node);
        node = node?.parent;
      } else if (token === ')') {
        node = stack.pop();
      } else if (node && !/^(?:\*|1-0|0-1|1\/2-1\/2|\.+)$/.test(token)) {
        node = this.child(node, token.replace(/[!?]+$/, ''));
      }
    }
  }

  // An active-line hint disambiguates repetitions and can reconstruct skipped
  // intermediate moves on a fast seek. FEN is authoritative when supplied;
  // rendered pieces rescue builds with only one of the two sources, or a
  // stale game object whose FEN has not caught up with the moved pieces.
  resolve({ fen = null, board = null, line = null, last = null, ply = null }) {
    const fields = fen?.split(' ') || [];
    // chess.js suppresses an en-passant square when no legal capture exists.
    if (fields[3] && fields[3] !== '-') {
      try { fields[3] = new Chess(fen).fen().split(' ')[3]; } catch { fen = null; }
    }
    const byFen = fen ? placement(fen) : null;
    const fromFen = fen
      ? this.locate({ board: byFen, fields, line, last, ply })
      : !board && Array.isArray(line)
        ? this.locate({ board: null, fields: [], line, last, ply })
        : null;

    // A valid FEN that has moved away from the cursor wins even while the
    // rendered pieces are still animating to the new squares. If it still
    // points at the current position while the pieces already moved, the
    // game object is the stale side: try the rendered placement instead.
    if (fromFen && (!board || board === fromFen.board || fromFen !== this.current)) return fromFen;
    if (!board) return fromFen;
    const fromBoard = this.locate({ board, fields: [], line, last, ply });
    if (fromBoard && fromBoard !== this.current) return fromBoard;
    return fromFen || fromBoard;
  }

  locate({ board, fields, line, last, ply }) {
    const matches = (candidate) => {
      const f = candidate.split(' ');
      return (!board || f[0] === board) && (!fields[1] || f[1] === fields[1]) &&
        (!fields[2] || f[2] === fields[2]) && (!fields[3] || f[3] === fields[3]) &&
        (!fields[4] || f[4] === fields[4]) && (!fields[5] || f[5] === fields[5]);
    };
    if (Array.isArray(line)) {
      let n = this.main[0];
      for (const token of line) {
        n = this.child(n, token);
        if (!n) break;
      }
      if (n && matches(n.fen) && (!last || moveMatches(n, last))) return n;
    }
    if (!board) return null;
    const candidates = (this.byBoard.get(board) || []).filter(n => matches(n.fen));
    const exact = candidates.filter(n => last && moveMatches(n, last));
    const known = exact.length ? exact : candidates;
    if (known.includes(this.main[ply])) return this.main[ply];
    const prev = this.current;
    if (known.includes(prev)) return prev;
    if (prev && known.includes(prev.parent)) return prev.parent;
    const direct = known.find(n => n.parent === prev);
    if (direct) return direct;

    const target = pieces(board);
    const attempt = parent => {
      const uci = transition(parent, target);
      return uci && this.child(parent, uci, matches);
    };
    // A transposition reached by a new move still gets its own edge.
    const next = prev && attempt(prev);
    if (next && (!last || moveMatches(next, last))) return next;
    if (known.length) return known[0];
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const parent = this.nodes[i];
      if (parent === prev || parent.turn === fields[1]) continue;
      const node = attempt(parent);
      if (node) return node;
    }
    return next || null;
  }

  pending(node) {
    const path = [];
    while (node && !node.main && !node.mark) {
      path.push(node);
      node = node.parent;
    }
    return path.reverse();
  }
}
