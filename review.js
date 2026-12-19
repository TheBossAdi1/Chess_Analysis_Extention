import { Chess } from './lib/chess.js';
import { EnginePool, poolSize, linesToEval, terminalEval } from './engine.js';
import { CLASSES, BAD, classify, accuracy } from './classify.js';

const $ = (s) => document.querySelector(s);

const CLASS_ORDER = [
  'brilliant', 'great', 'forced', 'best', 'excellent', 'good',
  'book', 'inaccuracy', 'mistake', 'miss', 'blunder',
];

// Accuracy → "Game rating". chess.com's number is engine-based; this is a
// monotonic approximation of the same idea, clearly labelled as an estimate.
const RATING_CURVE = [
  [0, 250], [40, 500], [50, 700], [60, 950], [70, 1250], [75, 1400],
  [80, 1600], [85, 1800], [90, 2050], [95, 2350], [100, 2900],
];

const state = {
  payload: null,
  moves: [],
  evals: [],
  marks: [],
  openings: null,
  times: null,
  cur: 0,
  flipped: false,
  depth: 17,
  whiteBottom: true,
  playing: null,
};

/* ------------------------------------------------------------------ boot --- */

boot();

async function boot() {
  const id = new URLSearchParams(location.search).get('g');
  const key = 'game_' + id;

  let payload = null;
  if (typeof chrome !== 'undefined' && chrome.storage) {
    try {
      const store = await chrome.storage.local.get(key);
      payload = store[key] || null;
    } catch (err) {
      console.warn('[AdiNalysis] review storage unavailable', err);
    }
  }
  if (!payload) {
    $('#loader-sub').textContent = 'No game found. Open a review from chess.com.';
    return;
  }

  state.payload = payload;
  state.whiteBottom = (payload.bottomColor || 'w') === 'w';
  state.flipped = !state.whiteBottom;
  state.times = normalizeTimes(payload.moveTimestamps);

  state.depth = Number($('#depth').value) || 17;

  $('#depth').addEventListener('change', (e) => {
    state.depth = Number(e.target.value) || 17;
    run();
  });

  $('#reanalyze').addEventListener('click', () => run());

  try {
    state.openings = await fetch('openings.json').then((r) => r.json());
  } catch (_) {
    state.openings = null;
  }

  parse(payload);
  wire();
  render();

  // The sidebar already analysed this game — reuse those numbers instead of
  // burning the CPU twice.
  const cached = payload.analysis;
  if (
    cached &&
    cached.engine === 'sf17-wintr5' &&
    Array.isArray(cached.marks) &&
    cached.marks.length === state.moves.length &&
    Array.isArray(cached.evals)
  ) {
    state.evals = cached.evals;
    state.marks = cached.marks;
    showReport();
  } else {
    run();
  }
}

function showReport() {
  $('#loader').hidden = true;
  $('#result').hidden = false;
  state.cur = Math.min(state.cur, state.moves.length);
  renderSummary();
  renderClasses();
  renderMoves();
  renderClock();
  renderInsight();
  render();
}

function parse(payload) {
  const chess = new Chess();
  if (payload.pgn) {
    chess.loadPgn(payload.pgn);
  } else if (payload.sanMoves) {
    for (const san of payload.sanMoves) {
      try { chess.move(san); } catch (_) { break; }
    }
  }
  state.moves = chess.history({ verbose: true });
  if (!state.moves.length) {
    $('#loader-sub').textContent = 'Could not read the moves from this game.';
    return;
  }
  renderPlayers();
}

/* -------------------------------------------------------------- analysis --- */

let running = false;

async function run() {
  if (running || !state.moves.length) return;
  running = true;

  try {
    $('#loader').hidden = false;
    $('#result').hidden = true;
    $('#loader-bar').style.width = '0%';

    const moves = state.moves;
    const fens = [moves[0].before, ...moves.map((m) => m.after)];
    const total = fens.length;
    const evals = new Array(total);
    const queue = [];

    for (let i = 0; i < total; i++) {
      const term = terminalEval(new Chess(fens[i]));
      if (term) evals[i] = term;
      else queue.push(i);
    }

    let done = 0;
    const pool = new EnginePool(poolSize(6), 16);

    try {
      await pool.map(queue, async (engine, i) => {
        const chess = new Chess(fens[i]);
        const lines = await engine.analyse(fens[i], { depth: state.depth, multipv: 2 });
        evals[i] = linesToEval(lines, chess.turn()) || { win: 50, cp: 0, text: '0.0' };
        done++;
        $('#loader-bar').style.width = Math.round((done / queue.length) * 100) + '%';
        $('#loader-sub').textContent = `${done} / ${queue.length} positions · ${pool.size} engines`;
      });
    } finally {
      pool.dispose();
    }

    state.evals = evals;

    const marks = [];
    for (let i = 0; i < moves.length; i++) {
      marks.push(classify(moves, evals, i, state.openings, marks));
    }
    state.marks = marks;

    showReport();
  } catch (err) {
    $('#loader').hidden = false;
    $('#loader-sub').textContent = 'Engine failed: ' + (err && err.message ? err.message : err);
  } finally {
    running = false;
  }
}

/* ---------------------------------------------------------------- stats --- */

// Average win-probability lost per move. Unlike centipawn loss this doesn't
// punish a sound sacrifice, so it agrees with the classification above.
function avgLossOf(color) {
  const list = state.marks
    .filter((_, i) => state.moves[i].color === color)
    .map((m) => Math.max(0, Math.min(100, m.loss || 0)));
  if (!list.length) return null;
  return list.reduce((a, b) => a + b, 0) / list.length;
}

function accuracyOf(color) {
  const list = state.marks.filter((_, i) => state.moves[i].color === color).map((m) => m.acc);
  return accuracy(list);
}

function countsFor(color) {
  const out = {};
  state.marks.forEach((m, i) => {
    if (state.moves[i].color !== color) return;
    out[m.cls] = (out[m.cls] || 0) + 1;
  });
  return out;
}

function estRating(acc) {
  if (acc == null) return null;
  const a = Math.max(0, Math.min(100, acc));
  for (let i = 1; i < RATING_CURVE.length; i++) {
    const [x0, y0] = RATING_CURVE[i - 1];
    const [x1, y1] = RATING_CURVE[i];
    if (a <= x1) {
      const t = (a - x0) / (x1 - x0);
      return Math.round(y0 + (y1 - y0) * t);
    }
  }
  return RATING_CURVE[RATING_CURVE.length - 1][1];
}

const ringColor = (acc) => {
  if (acc == null) return '#3d3a37';
  if (acc >= 90) return '#81b64c';
  if (acc >= 80) return '#95b776';
  if (acc >= 70) return '#f7c631';
  if (acc >= 60) return '#ffa459';
  return '#fa412d';
};

function playerOf(color) {
  const p = state.payload && state.payload.players;
  if (!p) return {};
  if (p.white || p.black) return (color === 'w' ? p.white : p.black) || {};
  if (p.bottom || p.top) {
    const b = p.bottom || {};
    const t = p.top || {};
    const cb = b.color && String(b.color)[0].toLowerCase();
    const ct = t.color && String(t.color)[0].toLowerCase();
    if (cb === color) return b;
    if (ct === color) return t;
    return color === (state.whiteBottom ? 'w' : 'b') ? b : t;
  }
  return {};
}

function playerName(color) {
  const p = playerOf(color);
  return p.username || p.name || (color === 'w' ? 'White' : 'Black');
}

function playerRating(color) {
  const p = playerOf(color);
  const r = p.rating ?? p.score ?? null;
  return typeof r === 'number' ? r : null;
}

function playerAvatar(color) {
  const p = playerOf(color);
  const a = p.avatar || p.avatarUrl || p.avatar_url || p.picture || null;
  return typeof a === 'string' && /^https?:\/\//.test(a) ? a : null;
}

function resultText() {
  const raw = state.payload.result || (state.payload.pgn || '').match(/\[Result "([^"]*)"\]/)?.[1] || '*';
  if (raw === '1-0') return 'White won';
  if (raw === '0-1') return 'Black won';
  if (raw === '1/2-1/2') return 'Draw';
  return raw === '*' ? '' : raw;
}

function openingName() {
  let name = null;
  for (const m of state.marks) {
    if (m && m.opening) name = m.opening;
  }
  return name;
}

/* --------------------------------------------------------------- render --- */

function renderPlayers() {
  const top = state.whiteBottom ? 'b' : 'w';
  const bot = state.whiteBottom ? 'w' : 'b';
  $('#p-top').innerHTML = playerCard(top);
  $('#p-bot').innerHTML = playerCard(bot);

  const res = resultText();
  document.title = res ? `${res} — AdiNalysis` : 'Game Review — AdiNalysis';
}

function playerCard(color) {
  const name = playerName(color);
  const rating = playerRating(color);
  const avatar = playerAvatar(color);
  const initial = (name || '?').trim().charAt(0).toUpperCase();

  const av = avatar
    ? `<img class="avatar" src="${esc(avatar)}" alt="" loading="lazy">`
    : `<div class="avatar fallback">${esc(initial)}</div>`;

  return `${av}
    <div class="who"><b>${esc(name)}</b>${
      rating != null ? `<span class="rating">(${rating})</span>` : ''
    }</div>
    <div class="side"><i class="${color}"></i>${color === 'w' ? 'White' : 'Black'}</div>`;
}

function renderSummary() {
  const accW = accuracyOf('w');
  const accB = accuracyOf('b');
  const aW = avgLossOf('w');
  const aB = avgLossOf('b');

  const bestOf = (color) => countsFor(color).best || 0;

  const card = (color, acc, a) => {
    const name = playerName(color);
    const rating = playerRating(color);
    const est = estRating(acc);
    return `<div class="acc-card">
      <div class="ring" style="--pct:${acc == null ? 0 : acc.toFixed(1)};--col:${ringColor(acc)}">
        <div class="ring-in"><b>${acc == null ? '–' : acc.toFixed(1)}</b><em>accuracy</em></div>
      </div>
      <div class="acc-meta">
        <div class="who"><span>${esc(name)}</span>${
          rating != null ? `<span class="rating">${rating}</span>` : ''
        }</div>
        <div class="stats">
          <span>Game rating <b>${est == null ? '–' : est}</b></span>
          <span title="Average win-probability lost per move">Avg. loss <b>${a == null ? '–' : a.toFixed(1) + '%'}</b></span>
          <span>Best <b>${bestOf(color)}</b></span>
        </div>
      </div>
    </div>`;
  };

  $('#summary').innerHTML = card('w', accW, aW) + card('b', accB, aB);

  $('#col-w').textContent = 'White';
  $('#col-b').textContent = 'Black';

  const opening = openingName();
  const res = resultText();
  const raw = state.payload.result || ((state.payload.pgn || '').match(/\[Result "([^"]*)"\]/) || [])[1] || '*';
  const winner = raw === '1-0' ? playerName('w') : raw === '0-1' ? playerName('b') : null;

  $('#rh-title').textContent = winner ? `${winner} won` : (res || 'Game Report');
  $('#rh-sub').textContent = [opening, res].filter(Boolean).join(' · ');

  const depth = (state.payload.analysis && state.payload.analysis.depth) || state.depth;
  $('#report-foot').textContent =
    `${state.moves.length} plies · depth ${depth} · Stockfish 17 lite · local engine`;
}

function renderClasses() {
  const cw = countsFor('w');
  const cb = countsFor('b');

  $('#classes').innerHTML = CLASS_ORDER.map((k) => {
    const c = CLASSES[k];
    const nw = cw[k] || 0;
    const nb = cb[k] || 0;
    const zero = !nw && !nb;
    return `<div class="cls-row${zero ? ' zero' : ''}" title="${c.label}">
      <span class="lbl"><i style="background:${c.color}">${c.sym}</i>${c.label}</span>
      <span class="n${nw ? ' has' : ''}">${nw}</span>
      <span class="n${nb ? ' has' : ''}">${nb}</span>
    </div>`;
  }).join('');
}

function badge(color, sym) {
  return `<i class="b" style="background:${color}">${sym}</i>`;
}

function renderMoves() {
  const { moves, marks, times } = state;
  const rows = [];

  for (let i = 0; i < moves.length; i += 2) {
    const cell = (j) => {
      if (!moves[j]) return '<span></span>';
      const m = moves[j];
      const mk = marks[j];
      const cls = mk ? CLASSES[mk.cls] : null;
      const t = times && times[j] != null ? times[j] : null;
      const lost = mk ? Math.max(0, mk.loss || 0).toFixed(1) : null;
      return `<button class="mv" data-i="${j}"${
        mk ? ` title="${esc(cls.label)} — ${lost}% win chance lost"` : ''
      }>
        ${cls ? badge(cls.color, cls.sym) : ''}
        <span class="san">${esc(m.san)}</span>
        ${t != null ? `<span class="t">${t.toFixed(1)}s</span>` : ''}
      </button>`;
    };
    rows.push(`<div class="mrow"><span class="mn">${i / 2 + 1}.</span>${cell(i)}${cell(i + 1)}</div>`);
  }

  $('#moves').innerHTML = rows.join('');
}

function clockStats() {
  const { moves, marks, times } = state;
  if (!times) return null;

  const me = state.whiteBottom ? 'w' : 'b';
  const buckets = [
    { label: 'Under 5 s', min: 0, max: 5 },
    { label: '5–15 s', min: 5, max: 15 },
    { label: 'Over 15 s', min: 15, max: Infinity },
  ];

  const rows = buckets.map((b) => {
    let n = 0;
    let bad = 0;
    let loss = 0;
    moves.forEach((m, i) => {
      if (m.color !== me) return;
      const t = times[i];
      if (t == null || t < b.min || t >= b.max) return;
      n++;
      loss += marks[i].loss;
      if (BAD.includes(marks[i].cls)) bad++;
    });
    return { ...b, n, bad, avg: n ? loss / n : 0 };
  });

  const totalN = rows.reduce((a, r) => a + r.n, 0);
  return { me, rows, totalN, fast: rows[0], slow: rows[2] };
}

function renderClock() {
  const box = $('#clock');
  const stats = clockStats();

  if (!stats) {
    box.innerHTML = `<div class="clock-note">No clock data for this game.<br>
      chess.com exposes per-move times on live games; this one didn't have them.</div>`;
    return;
  }
  if (!stats.totalN) {
    box.innerHTML = `<div class="clock-note">No clock data for your moves.</div>`;
    return;
  }

  const { rows, fast, slow } = stats;
  const isLeak = fast.n >= 3 && slow.n >= 3 && fast.avg > slow.avg * 1.5;
  const scale = Math.max(2, ...rows.map((r) => r.avg)) * 1.15;

  const verdict = isLeak
    ? `You give up <b>${fast.avg.toFixed(1)}%</b> win chance per move when you play fast,
       versus <b>${slow.avg.toFixed(1)}%</b> when you take your time. Speed is your leak.`
    : `Your fast and slow moves cost about the same. Speed isn't the problem in this game.`;

  const worst = rows.filter((r) => r.n).reduce((a, b) => (b.avg > a.avg ? b : a));
  const hero = worst
    ? `<div class="clock-hero${isLeak || worst.avg >= 5 ? ' bad' : ''}">
         <div class="ch-big">${worst.avg.toFixed(1)}%</div>
         <div class="ch-lbl">win chance lost per move<br>with ${worst.label.toLowerCase()}</div>
       </div>`
    : '';

  box.innerHTML = `
    ${hero}
    <div class="clock-bars">
      ${rows
        .map(
          (r) => `<div class="cb-row${r.bad > 0 ? ' bad' : ''}">
            <span class="cb-lbl">${r.label}</span>
            <span class="cb-track"><i style="width:${Math.min(100, (r.avg / scale) * 100).toFixed(1)}%"></i></span>
            <b>${r.avg.toFixed(1)}%</b>
            <span class="cb-n">${r.n} moves${r.bad ? ` · ${r.bad} bad` : ''}</span>
          </div>`
        )
        .join('')}
    </div>
    <div class="clock-note">${verdict}</div>`;
}

// One-line clock verdict on the Review tab, where the eye actually lands.
function renderInsight() {
  const box = $('#insight');
  if (!box) return;

  const stats = clockStats();
  if (!stats || !stats.totalN) {
    box.innerHTML = '';
    return;
  }

  const { fast, slow } = stats;
  if (fast.n < 3 || slow.n < 3) {
    box.innerHTML = `<b>Clock:</b> ${fast.n} fast and ${slow.n} slow moves — not enough
      of both to judge how time pressure affects you.`;
    return;
  }

  box.innerHTML =
    fast.avg > slow.avg * 1.5
      ? `<b>Clock:</b> you lose <b>${fast.avg.toFixed(1)}%</b> win chance per move when you
         play fast, against <b>${slow.avg.toFixed(1)}%</b> when you take your time.
         Speed is your leak.`
      : `<b>Clock:</b> fast and slow moves cost about the same here — speed wasn't
         the problem in this game.`;
}

/* ---------------------------------------------------------------- board --- */

function render() {
  const { moves, marks, evals, cur, flipped } = state;
  if (!moves.length) return;

  const fen = cur === 0 ? moves[0].before : moves[cur - 1].after;
  const chess = new Chess(fen);
  const last = cur > 0 ? moves[cur - 1] : null;
  const mark = cur > 0 ? marks[cur - 1] : null;

  let html = '';
  for (let dr = 0; dr < 8; dr++) {
    for (let dc = 0; dc < 8; dc++) {
      const file = flipped ? 7 - dc : dc;
      const rank = flipped ? dr + 1 : 8 - dr;
      const sq = 'abcdefgh'[file] + rank;
      const light = (file + rank) % 2 === 0;
      const piece = chess.get(sq);

      html += `<div class="sq ${light ? 'l' : 'd'}" data-sq="${sq}">`;
      if (last && (last.from === sq || last.to === sq)) html += '<div class="hl"></div>';
      if (piece) html += `<div class="pc ${piece.color}${piece.type}"></div>`;
      if (dr === 7) html += `<span class="cf">${'abcdefgh'[file]}</span>`;
      if (dc === 0) html += `<span class="cr">${rank}</span>`;
      if (last && mark && last.to === sq) {
        const c = CLASSES[mark.cls];
        html += `<div class="badge" style="background:${c.color}" title="${c.label}">${c.sym}</div>`;
      }
      html += '</div>';
    }
  }
  $('#board').innerHTML = html;

  const ev = evals[cur] || evals[evals.length - 1] || { win: 50, text: '0.0' };
  $('#evalfill').style.height = Math.max(0, Math.min(100, ev.win)) + '%';
  $('#evaltxt').textContent = ev.text || '0.0';

  const total = Math.max(1, moves.length);
  $('#evalplay').style.top = `calc(${(1 - cur / total) * 100}% - 1px)`;

  document.querySelectorAll('#moves .mv').forEach((node) => {
    const on = Number(node.dataset.i) === cur - 1;
    node.classList.toggle('cur', on);
    if (on) node.scrollIntoView({ block: 'nearest' });
  });

  drawGraph();
}

/* ---------------------------------------------------------------- graph --- */

function drawGraph() {
  const cv = $('#graph');
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  if (!w || !h) return;

  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const { evals, marks, cur } = state;
  if (!evals.length) return;

  const n = evals.length - 1;
  const x = (i) => (n ? (i / n) * w : 0);
  const y = (win) => h - (win / 100) * h;

  ctx.fillStyle = '#1e1c19';
  ctx.fillRect(0, 0, w, h);

  // White advantage under the curve.
  ctx.beginPath();
  ctx.moveTo(0, h);
  evals.forEach((e, i) => ctx.lineTo(x(i), y(e ? e.win : 50)));
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fillStyle = 'rgba(232,230,227,.86)';
  ctx.fill();

  ctx.beginPath();
  evals.forEach((e, i) => {
    const px = x(i);
    const py = y(e ? e.win : 50);
    i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
  });
  ctx.strokeStyle = '#f5c451';
  ctx.lineWidth = 1.4;
  ctx.stroke();

  // Markers on the moves worth looking at.
  const DOTS = ['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder'];
  const step = w / Math.max(1, n);
  if (step >= 3) {
    marks.forEach((m, i) => {
      if (!DOTS.includes(m.cls)) return;
      const e = evals[i + 1];
      if (!e) return;
      ctx.beginPath();
      ctx.arc(x(i + 1), y(e.win), 2.6, 0, Math.PI * 2);
      ctx.fillStyle = CLASSES[m.cls].color;
      ctx.fill();
    });
  }

  // Playhead.
  const px = x(Math.min(cur, n));
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, h);
  ctx.strokeStyle = 'rgba(245,196,81,.95)';
  ctx.lineWidth = 1;
  ctx.stroke();
}

/* ------------------------------------------------------------------ wire --- */

function wire() {
  const go = (i) => {
    state.cur = Math.max(0, Math.min(state.moves.length, i));
    render();
  };

  $('#n-first').onclick = () => go(0);
  $('#n-prev').onclick = () => go(state.cur - 1);
  $('#n-next').onclick = () => go(state.cur + 1);
  $('#n-last').onclick = () => go(state.moves.length);
  $('#n-flip').onclick = () => { state.flipped = !state.flipped; render(); };

  $('#moves').addEventListener('click', (e) => {
    const node = e.target.closest('.mv');
    if (node) go(Number(node.dataset.i) + 1);
  });

  document.querySelectorAll('.tabs button').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b === btn));
      $('#tab-review').hidden = btn.dataset.tab !== 'review';
      $('#tab-moves').hidden = btn.dataset.tab !== 'moves';
      $('#tab-clock').hidden = btn.dataset.tab !== 'clock';
      if (btn.dataset.tab === 'moves') render();
    };
  });

  $('#n-play').onclick = togglePlay;

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLSelectElement) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); go(state.cur - 1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(state.cur + 1); }
    else if (e.key === 'Home') { e.preventDefault(); go(0); }
    else if (e.key === 'End') { e.preventDefault(); go(state.moves.length); }
    else if (e.key === 'f' || e.key === 'F') { state.flipped = !state.flipped; render(); }
    else if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  });

  window.addEventListener('resize', drawGraph);

  wireEvalBar(go);
  wireGraph(go);
}

function togglePlay() {
  if (state.playing) {
    clearInterval(state.playing);
    state.playing = null;
    $('#n-play').innerHTML = '&#9654;';
    return;
  }
  if (state.cur >= state.moves.length) {
    state.cur = 0;
    render();
  }
  $('#n-play').innerHTML = '&#10074;&#10074;';
  state.playing = setInterval(() => {
    if (state.cur >= state.moves.length) {
      clearInterval(state.playing);
      state.playing = null;
      $('#n-play').innerHTML = '&#9654;';
      return;
    }
    state.cur++;
    render();
  }, 700);
}

// The eval bar is a vertical timeline: drag it to scrub through the game.
function wireEvalBar(go) {
  const bar = $('#evalbar');
  const tip = $('#evaltip');
  let dragging = false;

  const plyFromEvent = (e) => {
    const r = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height));
    return Math.round(pct * state.moves.length);
  };

  const showTip = (e) => {
    const ply = plyFromEvent(e);
    const ev = state.evals[ply];
    const label = ply === 0 ? 'Start' : `${Math.ceil(ply / 2)}. ${state.moves[ply - 1].san}`;
    tip.textContent = `${label} · ${ev ? ev.text : '–'}`;
    tip.style.top = e.clientY - bar.getBoundingClientRect().top + 'px';
    tip.classList.add('on');
  };

  bar.addEventListener('pointerdown', (e) => {
    dragging = true;
    bar.classList.add('dragging');
    bar.setPointerCapture(e.pointerId);
    showTip(e);
    go(plyFromEvent(e));
  });

  bar.addEventListener('pointermove', (e) => {
    showTip(e);
    if (dragging) go(plyFromEvent(e));
  });

  const end = (e) => {
    dragging = false;
    bar.classList.remove('dragging');
    if (e && e.pointerId != null && bar.hasPointerCapture?.(e.pointerId)) {
      bar.releasePointerCapture(e.pointerId);
    }
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  bar.addEventListener('pointerleave', () => {
    if (!dragging) tip.classList.remove('on');
  });
}

// The graph is the scrubber chess.com's review uses: click or drag to seek.
function wireGraph(go) {
  const cv = $('#graph');
  const tip = $('#graph-tip');
  let dragging = false;

  const plyFromEvent = (e) => {
    const r = cv.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    return Math.round(pct * state.moves.length);
  };

  const showTip = (e) => {
    if (!state.evals.length) return;
    const ply = plyFromEvent(e);
    const ev = state.evals[ply];
    const label = ply === 0 ? 'Start' : `${Math.ceil(ply / 2)}. ${state.moves[ply - 1].san}`;
    tip.textContent = `${label} · ${ev ? ev.text : '–'}`;
    const r = cv.getBoundingClientRect();
    tip.style.left = Math.max(30, Math.min(r.width - 30, e.clientX - r.left)) + 'px';
    tip.classList.add('on');
  };

  cv.addEventListener('pointerdown', (e) => {
    dragging = true;
    cv.setPointerCapture(e.pointerId);
    showTip(e);
    go(plyFromEvent(e));
  });
  cv.addEventListener('pointermove', (e) => {
    showTip(e);
    if (dragging) go(plyFromEvent(e));
  });
  const end = (e) => {
    dragging = false;
    if (e && e.pointerId != null && cv.hasPointerCapture?.(e.pointerId)) {
      cv.releasePointerCapture(e.pointerId);
    }
  };
  cv.addEventListener('pointerup', end);
  cv.addEventListener('pointercancel', end);
  cv.addEventListener('pointerleave', () => {
    if (!dragging) tip.classList.remove('on');
  });
}

/* ----------------------------------------------------------------- utils --- */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// chess.com's moveTimestamps shape has shifted before. Accept the plausible
// shapes instead of trusting one: per-move durations, epoch timestamps, or
// objects wrapping either.
function normalizeTimes(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;

  const nums = raw
    .map((v) => (v && typeof v === 'object' ? (v.time ?? v.timestamp ?? v.t ?? null) : v))
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  if (nums.length < 2) return null;

  const max = Math.max(...nums);

  if (max > 1e12) {
    return nums.map((v, i) => (i === 0 ? 0 : Math.max(0, (v - nums[i - 1]) / 1000)));
  }

  return nums.map((v) => (v >= 1000 ? v / 1000 : v / 10));
}
