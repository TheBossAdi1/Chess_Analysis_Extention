import { Chess } from './lib/chess.js';
import { canonicalFen } from './continuation.js';
import { RETRY_CLASSES, MAX_ATTEMPTS, blankProgress, applyAttempt, boardSquares, buildQueue,
  legalAttempt, nativeAttempt, newSession, summarize, unsuccessful } from './training.js';
import { acceptableAlternatives, gradeAttempt, knownAttempt, matchesAttempt } from './training-eval.js';
import { answerEvidence, attemptConcept, numberedLine, retryHint } from './training-hints.js';
import { readRetries } from './training-storage.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const btn = (key, text, disabled = false) => `<button type="button" data-retry="${key}"${disabled ? ' disabled' : ''}>${esc(text)}</button>`;
const colorName = color => color === 'b' ? 'Black' : 'White';
const glyph = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const pieceName = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };
const success = { best: 'Best move', equal: 'Equally strong alternative', improvement: 'Good improvement' };

export function createTraining(host) {
  let context, session, mode, board, selected, promotions, anchor, nativeFen, pending, feedback, notice;
  let root, flipped, evidence, moveChoice, nativeGesture = 0, gesture = 0, epoch = 0;
  let options, resume, candidates, individual;
  const failedSaves = new Set();
  const committed = new Map();
  const saves = new Map();
  let saveTail = Promise.resolve();
  const active = () => !!mode;
  const position = () => session?.queue[session.index];
  const record = () => session.progress[position().id] || blankProgress();
  const valid = () => active() && host.valid(context);

  function mount(el) {
    if (root === el) return;
    root = el;
    el.addEventListener('click', click);
    el.addEventListener('change', change);
    el.addEventListener('keydown', keys);
    render();
  }

  function cancelAttempt() {
    epoch++;
    if (!pending) return;
    clearTimeout(pending.timer);
    host.send({ type: 'variation-cancel', training: true, id: pending.id }).catch(() => {});
    pending = null;
  }

  function close(restore = false) {
    if (!mode) return;
    gesture++;
    cancelAttempt();
    const old = context;
    const usedNative = moveChoice === 'native' || context?.nativeUsed;
    mode = context = session = board = anchor = null;
    render();
    host.modeChanged();
    if (restore && usedNative && host.valid(old)) host.restore(old);
  }

  async function check(observed) {
    const current = context;
    if (!valid()) { close(); return false; }
    let confirmed = false;
    try { confirmed = await host.verify(current, observed); } catch { /* fail closed */ }
    if (context !== current) return false;
    if (!confirmed || !valid()) { close(); return false; }
    return true;
  }

  function save() {
    session.updatedAt = Date.now();
    session.revision++;
    const snapshot = structuredClone(session);
    saveTail = saveTail.then(async () => {
      if (failedSaves.has(snapshot.id)) return;
      try {
        const id = crypto.randomUUID();
        const result = await new Promise(resolve => {
          const timer = setTimeout(() => { saves.delete(id); resolve(null); }, 5000);
          saves.set(id, result => { clearTimeout(timer); saves.delete(id); resolve(result); });
          host.send({ type: 'retry-save', id, session: snapshot,
            expectedRevision: committed.get(snapshot.id) || 0 }).catch(() => saves.get(id)?.(null));
        });
        if (!result?.ok) {
          if (result?.error === 'changed-in-another-tab') failedSaves.add(snapshot.id);
          throw Error(result?.error);
        }
        committed.set(snapshot.id, snapshot.revision);
      } catch {
        if (session?.id === snapshot.id) {
          notice = 'Progress could not be saved. You can continue in this tab.';
          render();
        }
      }
    });
  }

  function update(patch) {
    session.progress[position().id] = { ...record(), ...patch };
    save();
  }

  const queue = () => buildQueue(candidates, options);
  async function open(ctx, only = null) {
    if (mode || !host.valid(ctx)) return;
    context = ctx;
    mode = 'setup';
    const current = context;
    individual = only;
    candidates = ctx.candidates;
    options = { color: ctx.mine || '', order: 'largest', classes: RETRY_CLASSES.slice() };
    resume = null;
    moveChoice = null;
    notice = '';
    host.modeChanged();
    if (!await check() || context !== current) return;
    await saveTail;
    const saved = await readRetries(ctx.game);
    if (context !== current || !valid()) return;
    resume = saved.filter(s => s.status !== 'finished' && s.queue?.length)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    render();
  }

  function resetBoard() {
    board = new Chess(position().fen);
    selected = null;
    promotions = null;
    anchor = null;
    nativeFen = null;
    nativeGesture = 0;
    if (moveChoice === 'native') host.seek(position());
  }

  function show(index) {
    cancelAttempt();
    session.index = index;
    session.status = index >= session.queue.length ? 'summary' : 'active';
    mode = session.status;
    feedback = evidence = null;
    root?.removeAttribute('data-attempt-cache');
    root?.removeAttribute('data-attempt-ms');
    if (position()) resetBoard();
    save();
    render();
  }

  function start(positions, previous) {
    if (!positions.length) return;
    session = newSession(crypto.randomUUID(), context.game, positions);
    if (previous) for (const p of positions) {
      // Replaying a seen solution cannot count as an independent solve.
      if (previous.progress[p.id]?.revealed || previous.progress[p.id]?.hints || previous.progress[p.id]?.seenAnswer) {
        session.progress[p.id] = { ...blankProgress(), seenAnswer: true };
      }
    }
    moveChoice = context.nativeAvailable ? 'native' : 'local';
    if (moveChoice === 'native') context.nativeUsed = true;
    flipped = context.flipped;
    show(0);
  }

  function snapshot(snap) {
    if (!valid() || mode !== 'active' || moveChoice !== 'native' || !position() || record().revealed) return;
    const p = position();
    const fen = canonicalFen(snap.fen);
    nativeFen = fen;
    if (pending && fen && fen !== pending.move.after) {
      cancelAttempt();
      feedback = null;
      render();
    }
    if (fen === p.fen && snap.node?.fen === p.fen &&
        (!snap.board || snap.board === p.fen.split(' ')[0])) {
      if (anchor !== snap.node) { anchor = snap.node; render(); }
      return;
    }
    if (!anchor || !snap.fen) return;
    const move = nativeGesture >= performance.now() ? nativeAttempt(p, anchor, snap) : null;
    anchor = null;
    nativeGesture = 0;
    if (move) attempt(move, snap.depth === p.config.depth ? snap.evaluation : null);
    else render();
  }

  async function attempt(move, cached) {
    const p = position();
    const r = record();
    if (r.revealed || success[feedback?.kind] || r.attempts.length >= MAX_ATTEMPTS) return;
    cancelAttempt();
    const stamp = epoch;
    const started = performance.now();
    if (!await check() || epoch !== stamp || position() !== p) return;
    if (moveChoice === 'native' && nativeFen !== move.after) return;
    board = new Chess(move.after);
    selected = promotions = null;
    const score = knownAttempt(p, move, cached);
    if (score) { finish(move, score, started, true); return; }
    const id = crypto.randomUUID();
    const job = { id, p, move, stamp, started };
    job.timer = setTimeout(() => fail(id), 35000);
    pending = job;
    render();
    host.send({ type: 'variation', training: true, id, fen: p.fen, uci: move.lan,
      depth: p.config.depth, before: p.before }).catch(() => fail(id));
  }

  function fail(id) {
    if (pending?.id !== id || !valid()) return;
    cancelAttempt();
    feedback = { error: 'Evaluation unavailable. Try again or reveal the answer.' };
    render();
  }

  async function receive(msg) {
    if (msg.type === 'retry-saved') { saves.get(msg.id)?.(msg.result); return; }
    const job = pending;
    if (!job || !msg.training || job.id !== msg.id || position() !== job.p) return;
    if (!matchesAttempt(job, msg)) {
      fail(job.id);
      return;
    }
    if (!await check() || pending !== job || epoch !== job.stamp) return;
    clearTimeout(job.timer);
    pending = null;
    finish(job.move, msg.score, job.started, false);
  }

  function finish(move, score, started, cached) {
    feedback = gradeAttempt(position(), move, score);
    if (!feedback) return;
    feedback.concept = attemptConcept(position(), move, score, feedback.accepted);
    root?.setAttribute('data-attempt-ms', (performance.now() - started).toFixed(1));
    root?.setAttribute('data-attempt-cache', cached ? 'hit' : 'miss');
    update(applyAttempt(record(), move, feedback));
    render();
  }

  function localSquare(square) {
    if (board.fen() !== position().fen || promotions || pending || record().revealed || success[feedback?.kind]) return;
    const piece = board.get(square);
    if (piece?.color === board.turn()) {
      selected = selected === square ? null : square;
      render(square);
      return;
    }
    if (!selected) return;
    const base = selected + square;
    const move = legalAttempt(position().fen, base);
    if (move) { attempt(move); return; }
    promotions = ['q', 'r', 'b', 'n'].map(p => legalAttempt(position().fen, base + p)).filter(Boolean);
    if (!promotions.length) promotions = null;
    render(square);
  }

  async function click(event) {
    const el = event.target.closest('button');
    if (!el || el.disabled || !root.contains(el) || !valid()) return;
    const action = el.dataset.retry;
    if (action === 'exit') { close(true); return; }
    const stamp = ++gesture;
    if (['prev', 'next', 'skip', 'reveal', 'reset', 'native', 'local'].includes(action)) cancelAttempt();
    if (!await check() || stamp !== gesture || !el.isConnected) return;
    if (el.dataset.square) { localSquare(el.dataset.square); return; }
    if (el.dataset.promotion) {
      const move = promotions?.find(m => m.promotion === el.dataset.promotion);
      if (move) attempt(move);
      return;
    }
    if (mode === 'setup') {
      if (action === 'start') start(individual ? [individual] : queue());
      if (action === 'resume' && resume) {
        session = structuredClone(resume);
        committed.set(session.id, session.revision);
        moveChoice = 'local';
        flipped = context.flipped;
        show(session.index);
      }
      return;
    }
    if (action === 'finish') { session.status = 'finished'; save(); close(true); return; }
    if (action === 'prev') { show(Math.max(0, session.index - 1)); return; }
    if (action === 'retry-missed') { const old = session; old.status = 'finished'; save(); start(unsuccessful(old), old); return; }
    if (!position()) return;
    if (action === 'skip' || action === 'next') {
      if (action === 'skip' && record().status === 'pending') update({ status: 'skipped' });
      show(session.index + 1);
    } else if (action === 'reveal') {
      evidence ||= answerEvidence(position());
      update({ revealed: true, status: record().status === 'pending' || record().status === 'skipped'
        ? 'revealed' : record().status, concepts: evidence.original?.basis === 'evaluation' ?
        [] : evidence.original?.tags.slice(0, 3) || [] });
    } else if (action === 'hint' && record().hints < 3 && !record().revealed) {
      const t = performance.now();
      evidence ||= answerEvidence(position());
      update({ hints: record().hints + 1 });
      root?.setAttribute('data-hint-ms', (performance.now() - t).toFixed(1));
    } else if (action === 'flip') {
      flipped = !flipped;
    } else if (['reset', 'native', 'local'].includes(action)) {
      if (action !== 'reset') moveChoice = action;
      if (moveChoice === 'native') context.nativeUsed = true;
      feedback = null;
      resetBoard();
    }
    render();
  }

  function change(event) {
    if (mode !== 'setup' || !valid()) return;
    const { name, value } = event.target;
    if (name === 'class') {
      options.classes = [...root.querySelectorAll('input[name=class]:checked')].map(e => e.value);
    } else if (['color', 'order', 'phase'].includes(name)) options[name] = value;
    const count = root.querySelector('.ccr-retry-count');
    const n = individual ? 1 : queue().length;
    if (count) count.textContent = `${n} eligible ${n === 1 ? 'position' : 'positions'}`;
    const startButton = root.querySelector('[data-retry=start]');
    if (startButton) startButton.disabled = !n;
  }

  function keys(event) {
    const dirs = { ArrowUp: -8, ArrowDown: 8, ArrowLeft: -1, ArrowRight: 1 };
    const square = event.target.dataset.square;
    if (!square || !Object.hasOwn(dirs, event.key)) return;
    const squares = boardSquares(flipped);
    const index = squares.indexOf(square);
    if ((event.key === 'ArrowLeft' && index % 8 === 0) || (event.key === 'ArrowRight' && index % 8 === 7)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const next = squares[index + dirs[event.key]];
    if (next) root.querySelector(`[data-square="${next}"]`)?.focus();
    event.preventDefault();
    event.stopPropagation();
  }

  const option = (value, label, name) =>
    `<option value="${value}"${options[name] === value ? ' selected' : ''}>${label}</option>`;
  function setup() {
    const n = individual ? 1 : queue().length;
    return (individual ? '<p>Try this position without seeing the recommendation.</p>' : `
      <div class="ccr-retry-controls">
      <label>Player <select name="color">${option('', 'Both players', 'color')}
      ${option('w', context.mine === 'w' ? 'My mistakes' : context.mine ? 'Opponent’s mistakes' : 'White', 'color')}
      ${option('b', context.mine === 'b' ? 'My mistakes' : context.mine ? 'Opponent’s mistakes' : 'Black', 'color')}</select></label>
      <label>Order <select name="order">${option('largest', 'Largest mistakes', 'order')}
      ${option('chronological', 'Chronological', 'order')}${option('random', 'Randomized', 'order')}</select></label>
      <label>Phase <select name="phase">${option('', 'All phases', 'phase')}
      ${['opening', 'middlegame', 'endgame'].map(p => option(p, p, 'phase')).join('')}</select></label></div>
      <fieldset><legend>Move classifications</legend>${RETRY_CLASSES.map(c =>
        `<label><input name="class" type="checkbox" value="${c}"${options.classes.includes(c) ? ' checked' : ''}> ${c}</label>`).join('')}</fieldset>`) +
      `<p class="ccr-retry-count" aria-live="polite">${n} eligible ${n === 1 ? 'position' : 'positions'}</p>` +
      `<div class="ccr-retry-controls">${btn('start', 'Start retry', !n)}${resume ? btn('resume', 'Resume saved session') : ''}</div>`;
  }

  function localBoard(hint) {
    return `<div class="ccr-retry-board" role="group" aria-label="Local training board, ${flipped ? 'Black' : 'White'} at bottom">
      ${boardSquares(flipped).map(sq => {
        const p = board.get(sq);
        return `<button type="button" data-square="${sq}" aria-label="${sq}${p ? ` ${colorName(p.color)} ${pieceName[p.type]}` : ' empty'}"
          class="${(sq.charCodeAt(0) + Number(sq[1])) % 2 ? 'light' : 'dark'} ${p?.color || ''}${hint === sq ? ' clue' : ''}"
          aria-pressed="${selected === sq}">${p ? glyph[p.type] : ''}</button>`;
      }).join('')}</div>${promotions ? `<div class="ccr-retry-controls">Promote to ${promotions.map(m =>
        `<button type="button" data-promotion="${m.promotion}">${pieceName[m.promotion]}</button>`).join('')}</div>` : ''}`;
  }

  function exercise() {
    const p = position(), r = record();
    const hint = r.hints && !r.revealed ? retryHint(evidence ||= answerEvidence(p), r.hints) : null;
    const solved = success[feedback?.kind];
    const details = r.revealed ? answer(p, r) : '';
    const message = pending ? 'Evaluating your move…'
      : feedback?.error || (solved ? `${solved}. Played-game score ${p.after.text}; your move ${feedback.attempt.text} (White’s perspective).`
        : feedback ? feedback.kind === 'insufficient'
          ? 'An improvement, but it gives up too much of what this position offers.' : 'This move does not improve enough on the original.' : '');
    const attemptTags = solved && feedback.kind === 'best' ? (evidence ||= answerEvidence(p)).improvement?.tags || [] : [];
    const fullMove = Number(p.fen.split(' ')[5]);
    const previous = p.color === 'b' ? `White’s move ${fullMove}.` : `Black’s move ${fullMove - 1}...`;
    return `<p>Position ${session.index + 1} of ${session.queue.length} · <b>${colorName(p.color)} to move</b></p>
      <progress value="${session.index + 1}" max="${session.queue.length}" aria-label="Retry position"></progress>
      <p>Find a stronger move than the one played in the game.</p>
      <div class="ccr-retry-controls">${btn('native', 'Use Chess.com board', moveChoice === 'native')}
      ${btn('local', 'Use local training board', moveChoice === 'local')}${moveChoice === 'local' ? btn('flip', 'Flip board') : ''}</div>
      ${moveChoice === 'local' ? `<details open class="ccr-local-training"><summary>Local training board</summary>${localBoard(hint?.square)}</details>`
        : `<p>${anchor ? 'Position verified. Play one move on Chess.com.' :
          `Use the native move list or Chess.com’s board navigation keys to reach ${p.ply > 1 ? previous : 'the start position'}, immediately before the retry move. The starting FEN must match. If it cannot be verified, use the local training board.`}</p>`}
      <p class="ccr-retry-feedback" role="status">${esc(message)} ${esc(feedback?.concept)}${attemptTags.length ? ` ${esc(attemptTags.join(' · '))}` : ''}</p>
      ${hint ? `<p class="ccr-retry-hint">Hint ${r.hints}: ${esc(hint.text)}</p>` : ''}
      ${r.attempts.length >= MAX_ATTEMPTS ? '<p>Attempt limit reached. Reveal or skip this position.</p>' : ''}
      ${details}
      <div class="ccr-retry-controls">${btn('hint', 'Hint', r.revealed || r.hints >= 3 || !!solved)}
      ${btn('reset', 'Retry again', r.revealed)}${btn('reveal', 'Reveal answer', r.revealed)}
      ${btn('prev', 'Previous', !session.index)}${btn('skip', 'Skip', r.status !== 'pending')}
      ${btn('next', 'Next position', !['solved', 'assisted', 'revealed', 'skipped'].includes(r.status))}</div>`;
  }

  function answer(p, r) {
    const { move, original, improvement } = evidence ||= answerEvidence(p);
    const alternatives = acceptableAlternatives(p);
    return `<section class="ccr-retry-answer"><h4>Answer and comparison</h4>
      <p>Played: <b>${esc(p.original.san)}</b> (${esc(p.after.text)}) · Recommended:
      <b>${esc(move?.san)}</b> (${esc(p.before.text)})</p>
      <p>Your attempts: ${r.attempts.length ? r.attempts.map(a => `${esc(a.san)} (${esc(a.score)})`).join(' · ') : 'None'}</p>
      ${alternatives.length ? `<p>Also acceptable: ${alternatives.map(a => `${esc(a.move.san)} (${esc(a.score)})`).join(' · ')}</p>` : ''}
      ${original ? `<p>${esc(original.text)}</p>` : ''}
      <p>${esc(improvement?.text || 'No specific engine-backed concept was verified for the recommendation.')}</p>
      <p class="ccr-retry-san">${esc(numberedLine(p)) || 'No continuation was cached.'}</p></section>`;
  }

  function summary() {
    const s = summarize(session);
    const counts = new Map();
    for (const r of Object.values(session.progress)) for (const tag of r.concepts || [])
      counts.set(tag, (counts.get(tag) || 0) + 1);
    const common = [...counts].filter(([, count]) => count > 1).sort((a, b) => b[1] - a[1]).slice(0, 3);
    return `<h4>Session summary</h4><p>Total ${s.total} · Solved independently ${s.independent} · Solved with hints ${s.assisted}
      · Revealed ${s.revealed} · Skipped ${s.skipped}</p>
      <p>First-attempt success ${(s.first * 100).toFixed(0)}% · Completion ${(s.completion * 100).toFixed(0)}%
      · Average attempts ${s.avg.toFixed(1)}</p>${common.length ? `<p>Common concepts: ${esc(common.map(([tag]) => tag).join(', '))}</p>` : ''}
      <p>Training does not change the game’s grades or accuracy.</p><div class="ccr-retry-controls">
      ${btn('retry-missed', 'Retry unsuccessful positions', !unsuccessful(session).length)}
      ${btn('prev', 'Previous')}${btn('finish', 'Finish and return to review')}</div>`;
  }

  function render(square) {
    if (!root) return;
    root.hidden = !mode;
    if (!mode) { root.replaceChildren(); return; }
    const focus = root.contains(document.activeElement) ? document.activeElement.dataset : null;
    const wasOpen = root.querySelector('.ccr-local-training')?.open ?? true;
    root.innerHTML = `<header><h3>Retry Mistakes</h3>${btn('exit', 'Exit')}</header>` +
      (mode === 'setup' ? setup() : mode === 'summary' ? summary() : exercise()) +
      (notice ? `<p role="status">${esc(notice)}</p>` : '');
    if (root.querySelector('.ccr-local-training') && !wasOpen) root.querySelector('.ccr-local-training').open = false;
    if (square || focus?.square) root.querySelector(`[data-square="${square || focus.square}"]`)?.focus();
    else if (focus?.retry) root.querySelector(`[data-retry="${focus.retry}"]:not(:disabled)`)?.focus();
  }

  return { mount, open, close, active, snapshot, receive, check,
    guard() { if (mode && !valid()) close(); },
    nativeInput() { if (valid() && anchor) nativeGesture = performance.now() + 5000; },
    nativeNavigation() { nativeGesture = 0; },
  };
}
