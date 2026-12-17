// Finished-game review in a dedicated AdiNalisis sidebar tab.
//
// Division of labour:
//   content script  → finds the game, injects the UI, colours the moves
//   offscreen doc   → runs Stockfish (page CSP forbids wasm-eval here)
//   background      → relays messages between the two
(() => {
  const TAG = 'chess-clock-review';
  const GAME_URL = /\/game\/(?:(live|daily)\/)?(\d+)/;

  const alive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; } };

  /* ---------------------------------------------------------------- data --- */

  function gameId() {
    const m = location.pathname.match(GAME_URL);
    return m ? { type: m[1] || null, id: m[2] } : null;
  }

  async function fetchGame(type, id) {
    const kinds = type ? [type] : ['live', 'daily'];
    for (const kind of kinds) {
      try {
        const res = await fetch(`/callback/${kind}/game/${id}`, { credentials: 'include' });
        if (!res.ok) continue;
        const json = await res.json();
        if (json && json.game) return json;
      } catch (_) { /* next kind */ }
    }
    return null;
  }

  function boardPgn() {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { window.removeEventListener('message', on); resolve(null); }, 1500);
      function on(e) {
        if (e.source !== window || !e.data || e.data.source !== TAG + '-page') return;
        clearTimeout(timer);
        window.removeEventListener('message', on);
        resolve(e.data);
      }
      window.addEventListener('message', on);
      window.postMessage({ source: TAG, type: 'get-pgn' }, location.origin);
    });
  }

  function scrapeMoves() {
    const nodes = document.querySelectorAll('.move-list .node, .main-line-row .node, wc-simple-move-list .node');
    const sans = [];
    nodes.forEach((n) => {
      const fig = n.querySelector('[data-figurine]');
      const text = (n.textContent || '').trim();
      const san = (fig ? fig.getAttribute('data-figurine') : '') + text;
      if (/^([KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](=[QRBN])?|O-O(-O)?)[+#]?$/.test(san)) sans.push(san);
    });
    return sans;
  }

  // data-time is deciseconds: data-time="11" renders as "1.1s".
  function scrapeTimes() {
    const nodes = document.querySelectorAll('[data-move-list-el="timestamp"][data-time]');
    const out = [];
    nodes.forEach((n) => {
      const v = Number(n.getAttribute('data-time'));
      if (Number.isFinite(v)) out.push(v);
    });
    return out.length ? out : null;
  }

  const isFinished = (pgn) => !!pgn && /^\[Result "(?:1-0|0-1|1\/2-1\/2)"\]/m.test(pgn);

  function toPgn(sans) {
    const parts = [];
    sans.forEach((san, i) => {
      if (i % 2 === 0) parts.push(`${i / 2 + 1}.`);
      parts.push(san);
    });
    return parts.join(' ');
  }

  // On /analysis there is no game id in the URL, so derive a stable one from
  // the PGN. It has to survive a page reload or the cached report is orphaned.
  function stableId(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return 'pgn_' + h.toString(36);
  }

  async function collect() {
    const cur = gameId();
    const out = {
      id: cur ? cur.id : 'local_' + Date.now(),
      url: location.href,
      pgn: null,
      moveTimestamps: null,
      bottomColor: null,
      players: null,
    };

    if (cur && cur.id) {
      const json = await fetchGame(cur.type, cur.id);
      if (json && json.game) {
        out.pgn = json.game.pgn || null;
        out.moveTimestamps = json.game.moveTimestamps || null;
        if (json.players && json.players.bottom && json.players.bottom.color) {
          out.bottomColor = String(json.players.bottom.color)[0].toLowerCase();
        }
        if (json.players) out.players = json.players;
      }
    }

    const fromBoard = await boardPgn();
    if (fromBoard) {
      if (!out.pgn && fromBoard.pgn) out.pgn = fromBoard.pgn;
      if (!out.bottomColor) out.bottomColor = fromBoard.flipped ? 'b' : 'w';
    }

    if (!out.pgn) {
      const sans = scrapeMoves();
      if (sans.length) out.pgn = toPgn(sans);
    }
    if (!out.moveTimestamps) out.moveTimestamps = scrapeTimes();
    if (!cur && out.pgn) out.id = stableId(out.pgn);
    return out;
  }

  // chess.com has shipped moveTimestamps in more than one shape: per-move
  // durations, epoch timestamps, or objects wrapping either. Accept all three.
  function normalizeTimes(raw) {
    if (!Array.isArray(raw) || !raw.length) return null;

    const nums = raw
      .map((v) => (v && typeof v === 'object' ? (v.time ?? v.timestamp ?? v.t ?? null) : v))
      .filter((v) => typeof v === 'number' && Number.isFinite(v));

    if (nums.length < 2) return null;

    const max = Math.max(...nums);

    // Epoch milliseconds: the time spent is the gap to the previous move.
    if (max > 1e12) {
      return nums.map((v, i) => (i === 0 ? 0 : Math.max(0, (v - nums[i - 1]) / 1000)));
    }

    // Durations: milliseconds if large, deciseconds if small (chess.com's
    // data-time attribute is deciseconds: 11 means 1.1s).
    return nums.map((v) => (v >= 1000 ? v / 1000 : v / 10));
  }

  /* ------------------------------------------------------------ the page --- */

  const sidebar = () =>
    document.querySelector(
      '#board-layout-sidebar, .board-layout-sidebar, .game-sidebar, #game-sidebar'
    );

  // A SAN-ish token. Used to tell real ply nodes from move-number cells, which
  // chess.com renders with the same `.node` class in some layouts.
  const SAN_RE = /^([KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](=[QRBN])?|O-O(-O)?)[+#]?$/;

  function nodeSan(node) {
    const fig = node.querySelector('[data-figurine]');
    const figTxt = fig ? fig.getAttribute('data-figurine') || '' : '';

    // Read only the node's own text, skipping anything we or chess.com append
    // as decoration (our badge, the per-move clock, the move number).
    let text = '';
    node.childNodes.forEach((c) => {
      if (c.nodeType === 1) {
        if (c.classList.contains('ccr-mark')) return;
        if (c.matches('[data-move-list-el="timestamp"]')) return;
        if (c.classList.contains('timestamp') || c.classList.contains('move-number')) return;
      }
      text += c.textContent || '';
    });

    return (figTxt + text).replace(/\s+/g, '');
  }

  function moveNodes() {
    const scope = sidebar() || listContainer() || document;

    const direct = [...scope.querySelectorAll('.node')].filter((n) => SAN_RE.test(nodeSan(n)));
    if (direct.length) return direct;

    const numbered = [...scope.querySelectorAll('[data-node], [data-ply]')]
      .filter((n) => SAN_RE.test(nodeSan(n)));
    if (numbered.length) return numbered;

    // Last resort: any leaf element whose whole text is a SAN token.
    return [...scope.querySelectorAll('span, div, button')]
      .filter((n) => !n.children.length && !n.closest('#ccr-sum') && SAN_RE.test(nodeSan(n)));
  }

  // chess.com numbers plies from 1 in data-node; trust that over DOM order.
  function plyIndex(node, fallback) {
    const v = Number(node.getAttribute('data-node') ?? node.getAttribute('data-ply'));
    return Number.isFinite(v) && v > 0 ? v - 1 : fallback;
  }

  function listContainer() {
    const scope = sidebar() || document;
    return scope.querySelector(
      'wc-simple-move-list, .move-list, .move-list-component, [class*="move-list"]'
    );
  }

  /* --------------------------------------------------------------- state --- */

  const state = {
    key: null,
    payload: null,
    status: 'idle',      // idle | waiting | analyzing | done | error
    done: 0,
    total: 0,
    marks: null,
    labels: null,
    evals: null,
    accuracy: null,
    times: null,
    depth: 17,
    cur: 0,              // ply being shown in the panel (0 = start)
    showArrow: true,     // draw the top engine-move arrows on the board
    error: null,
    pendingPgn: null,    // PGN of the analysis currently in flight
    lastErrorAt: 0,
  };

  const CLASS_ORDER = [
    'brilliant', 'great', 'forced', 'book', 'best', 'excellent', 'good',
    'inaccuracy', 'mistake', 'miss', 'blunder',
  ];

  // Same table as classify.js (a content script can't import ES modules), used
  // when a cached report is painted without the offscreen document running.
  const LABELS = {
    brilliant:  { label: 'Brilliant',  sym: '!!', color: '#26c2a3' },
    great:      { label: 'Great',      sym: '!',  color: '#749bbf' },
    forced:     { label: 'Forced',     sym: 'F',  color: '#8e6cc8' },
    best:       { label: 'Best',       sym: '★',  color: '#81b64c' },
    excellent:  { label: 'Excellent',  sym: '✓',  color: '#81b64c' },
    good:       { label: 'Good',       sym: '+',  color: '#95b776' },
    book:       { label: 'Book',       sym: 'B',  color: '#d5a47d' },
    inaccuracy: { label: 'Inaccuracy', sym: '?!', color: '#f7c631' },
    miss:       { label: 'Miss',       sym: '×',  color: '#ff7769' },
    mistake:    { label: 'Mistake',    sym: '?',  color: '#ffa459' },
    blunder:    { label: 'Blunder',    sym: '??', color: '#fa412d' },
  };

  // Accuracy → "Game rating". chess.com's number is engine-based; this is a
  // monotonic approximation of the same idea, labelled as an estimate.
  const RATING_CURVE = [
    [0, 250], [40, 500], [50, 700], [60, 950], [70, 1250], [75, 1400],
    [80, 1600], [85, 1800], [90, 2050], [95, 2350], [100, 2900],
  ];

  function estRating(acc) {
    if (acc == null) return null;
    const a = Math.max(0, Math.min(100, acc));
    for (let i = 1; i < RATING_CURVE.length; i++) {
      const [x0, y0] = RATING_CURVE[i - 1];
      const [x1, y1] = RATING_CURVE[i];
      if (a <= x1) return Math.round(y0 + ((y1 - y0) * (a - x0)) / (x1 - x0));
    }
    return RATING_CURVE[RATING_CURVE.length - 1][1];
  }

  function playerOf(color) {
    const p = state.payload && state.payload.players;
    if (!p) return {};
    if (p.white || p.black) return (color === 'w' ? p.white : p.black) || {};
    const b = p.bottom || {};
    const t = p.top || {};
    const cb = b.color && String(b.color)[0].toLowerCase();
    const ct = t.color && String(t.color)[0].toLowerCase();
    if (cb === color) return b;
    if (ct === color) return t;
    return color === (state.payload.bottomColor === 'b' ? 'b' : 'w') ? b : t;
  }

  function playerName(color) {
    const player = playerOf(color);
    const side = color === 'w' ? 'White' : 'Black';
    const header = state.payload?.pgn?.match(new RegExp(`^\\[${side} "([^"]+)"\\]`, 'm'));
    return player.username || player.name || header?.[1] || side;
  }

  const playerRating = (color) => {
    const r = playerOf(color).rating ?? playerOf(color).score;
    return typeof r === 'number' ? r : null;
  };

  function resultText() {
    const raw =
      (state.payload && state.payload.result) ||
      ((state.payload && state.payload.pgn) || '').match(/\[Result "([^"]*)"\]/)?.[1] ||
      '*';
    if (raw === '1-0') return 'White won';
    if (raw === '0-1') return 'Black won';
    if (raw === '1/2-1/2') return 'Draw';
    return raw === '*' ? '' : raw;
  }

  function rawResult() {
    return (
      (state.payload && state.payload.result) ||
      ((state.payload && state.payload.pgn) || '').match(/\[Result "([^"]*)"\]/)?.[1] ||
      '*'
    );
  }

  function openingName() {
    let name = null;
    for (const m of state.marks || []) if (m && m.opening) name = m.opening;
    return name;
  }

  /* ------------------------------------------------------------- summary --- */

  // Keep the native move list mounted: graph seeks use its actual click handlers.
  // Match the top row by its neighbours, not the second "Analysis" engine switch.
  function findTabRow(host) {
    const name = (node) => (node.getAttribute('aria-label') || node.textContent)
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '').trim();
    const candidates = host.querySelectorAll('button, a, [role="tab"], [aria-label], span, div, li, label, [class*="tab"]');
    let alternative;
    for (const node of candidates) {
      if (node.closest('#ccr-sum, #ccr-tab, #ccr-fallback, .move-list, wc-simple-move-list') ||
          !/^analysis$/i.test(name(node))) continue;
      for (let item = node; item && item !== host; item = item.parentElement) {
        const row = item.parentElement;
        if (row === host || !row) break;
        const peers = [...row.children].filter((n) => n !== item && n.id !== 'ccr-tab');
        if (peers.some((n) => /^(new game|games|players|play|game review)$/i.test(name(n)))) {
          return { row, item };
        }
        if (!alternative && peers.length && row.matches('[role="tablist"], nav, [class*="tabs"]')) {
          alternative = { row, item };
        }
      }
    }
    return alternative;
  }

  let tabs = null;
  let reviewOpen = false;
  const chartIcon = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="2" y="14" width="5" height="8" rx="1.4"/><rect x="9.5" y="8" width="5" height="14" rx="1.4"/>
    <rect x="17" y="2" width="5" height="20" rx="1.4"/></svg>`;

  function layoutTab() {
    if (!tabs) return;
    const { host, row, panel, item } = tabs;
    const top = row.getBoundingClientRect().bottom - host.getBoundingClientRect().top + host.scrollTop - host.clientTop;
    panel.style.top = `${Math.max(0, top)}px`;
    const height = item.getBoundingClientRect().height;
    if (height) tabs.button.style.height = `${height}px`;
    if (reviewOpen && state.marks) drawGraph(panel);
  }

  function applySelection() {
    const { row, panel, button, item } = tabs;
    row.toggleAttribute('data-ccr-open', reviewOpen);
    button.setAttribute('aria-selected', String(reviewOpen));
    if (row.id === 'ccr-fallback') item.setAttribute('aria-selected', String(!reviewOpen));
    panel.hidden = !reviewOpen;
    layoutTab();
  }

  function selectReview(open) {
    reviewOpen = open;
    if (!tabs) return;
    applySelection();
    if (open) paint();
  }

  function unmountTab() {
    if (!tabs) return;
    const { host, row, panel, button, observer, events } = tabs;
    events.abort();
    observer.disconnect();
    button.remove();
    panel.remove();
    row.removeAttribute('data-ccr-open');
    row.removeAttribute('data-ccr-row');
    if (row.id === 'ccr-fallback') row.remove();
    host.removeAttribute('data-ccr-host');
    tabs = null;
  }

  function ensureSummary() {
    const host = sidebar() || listContainer()?.parentElement;
    if (!host) { unmountTab(); return null; }
    if (tabs && tabs.host === host && tabs.button.isConnected && tabs.panel.isConnected &&
        tabs.row.contains(tabs.item) && tabs.button.previousElementSibling === tabs.item &&
        (tabs.row.id !== 'ccr-fallback' || !findTabRow(host))) return tabs.panel;

    unmountTab();
    // A framework may replace a sidebar with a clone, including our old markup.
    host.querySelectorAll('#ccr-tab, #ccr-sum, #ccr-fallback').forEach((el) => el.remove());
    let native = findTabRow(host);
    if (!native) {
      // Some post-game layouts only expose a move list.
      const row = document.createElement('div');
      row.id = 'ccr-fallback';
      row.setAttribute('role', 'tablist');
      row.innerHTML = '<button type="button" role="tab">Analysis</button>';
      host.prepend(row);
      native = { row, item: row.firstElementChild };
    }
    const { row, item } = native;
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'ccr-tab';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', 'ccr-sum');
    button.innerHTML = `${chartIcon}<span>AdiNalisis</span>`;
    const panel = document.createElement('section');
    panel.id = 'ccr-sum';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'ccr-tab');
    panel.tabIndex = 0;
    panel.innerHTML = '<div class="ccr-status" role="status"></div><div class="ccr-body"></div>';
    if (getComputedStyle(host).position === 'static') host.setAttribute('data-ccr-host', '');
    row.setAttribute('data-ccr-row', getComputedStyle(row).display.includes('grid') ? 'grid' : 'flex');
    item.after(button);
    host.append(panel);
    const observer = new ResizeObserver(layoutTab);
    const events = new AbortController();
    tabs = { host, row, item, button, panel, observer, events };
    observer.observe(host);
    observer.observe(row);
    observer.observe(item);
    row.addEventListener('click', (e) => {
      if (button.contains(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        selectReview(true);
      } else if (reviewOpen) selectReview(false);
    }, { capture: true, signal: events.signal });
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { selectReview(false); button.focus(); }
    });
    panel.addEventListener('click', (e) => {
      const arrow = e.target.closest('.ccr-arrow-toggle');
      if (arrow) {
        state.showArrow = !state.showArrow;
        arrow.classList.toggle('off', !state.showArrow);
        arrow.setAttribute('aria-pressed', String(state.showArrow));
        paintBoardIcon();
      }
      const stats = e.target.closest('.ccr-more');
      if (stats) {
        const extra = panel.querySelector('#ccr-extra');
        extra.hidden = !extra.hidden;
        stats.setAttribute('aria-expanded', String(!extra.hidden));
        setText(stats.querySelector('span'), extra.hidden ? 'View All Stats' : 'Show Less');
      }
    });
    applySelection();
    return panel;
  }

  // Writing textContent/innerHTML with an unchanged value still creates DOM
  // mutations, and our MutationObserver would then repaint forever. Only write
  // when the value actually changes.
  function setText(node, value) {
    const next = String(value);
    if (node && node.textContent !== next) node.textContent = next;
  }

  function setHtml(node, html) {
    if (node && node.innerHTML !== html) node.innerHTML = html;
  }

  function countsFor(color) {
    const out = {};
    (state.marks || []).forEach((m, i) => {
      if (m.color !== color) return;
      out[m.cls] = (out[m.cls] || 0) + 1;
    });
    return out;
  }

  function avgLossOf(color) {
    const list = (state.marks || [])
      .filter((m) => m.color === color)
      .map((m) => Math.max(0, Math.min(100, m.loss || 0)));
    if (!list.length) return null;
    return list.reduce((a, b) => a + b, 0) / list.length;
  }

  function accuracyOf(color) {
    if (state.accuracy && typeof state.accuracy[color] === 'number') return state.accuracy[color];
    const list = (state.marks || []).filter((m) => m.color === color).map((m) => m.acc);
    if (!list.length) return null;
    const mean = list.reduce((a, b) => a + b, 0) / list.length;
    const harmonic = list.length / list.reduce((a, b) => a + 1 / Math.max(b, 1), 0);
    return (mean + harmonic) / 2;
  }

  /* -------------------------------------------------------------- render --- */

  function paint() {
    const el = ensureSummary();
    if (!el) return;

    const status = el.querySelector('.ccr-status');
    status.hidden = state.status === 'done';
    if (!state.marks || !state.labels) {
      const pct = state.total ? Math.round(100 * state.done / state.total) : 0;
      status.toggleAttribute('data-progress', state.status === 'analyzing');
      status.style.setProperty('--done', `${pct}%`);
      setText(status, state.status === 'error' ? state.error || 'Analysis failed' :
        state.status === 'analyzing' ? `Analyzing game… ${pct}%` : 'Preparing game review…');
      return;
    }
    renderBody(el);
    decorate();
    syncCur(el);
    if (reviewOpen) drawGraph(el);
    updateEvalBar(el);
    updateInspector(el);
    markCur(el);
  }

  function bodySignature() {
    const p = state.payload || {};
    return [
      p.id || '',
      state.marks.length,
      state.accuracy ? Math.round(state.accuracy.w * 10) + ':' + Math.round(state.accuracy.b * 10) : '',
      openingName() || '',
    ].join('|');
  }

  function renderBody(el) {
    const body = el.querySelector('.ccr-body');
    if (!body) return;

    const sig = bodySignature();
    if (body.dataset.sig !== sig) {
      body.dataset.sig = sig;
      body.innerHTML = `
        <div class="ccr-evalwrap">
          <canvas class="ccr-graph" role="slider" tabindex="0" aria-label="Game evaluation by move" aria-valuemin="0" aria-valuemax="${state.marks.length}"></canvas>
          <div class="ccr-tip"></div>
        </div>
        <div class="ccr-inspect" aria-live="polite" hidden></div>
        ${cardsHtml()}
        ${advancedHtml()}
        ${classesHtml()}
        ${resultHtml()}
        <div class="ccr-evalbar"><div class="ccr-evalfill"></div><span class="ccr-evaltxt"><b>0.0</b></span></div>
        ${footHtml()}`;
      wireGraph(el);
    }
  }

  function resultHtml() {
    const raw = rawResult();
    const winner = raw === '1-0' ? playerName('w') : raw === '0-1' ? playerName('b') : null;
    const res = resultText();
    const score = rawResult() === '*' ? '' : rawResult();
    const opening = openingName();
    return `<div class="ccr-result">
      <div class="ccr-winner">${esc(winner ? winner + ' won' : res || 'Game review')}</div>
      <div class="ccr-sub">${esc([opening, score].filter(Boolean).join(' · '))}</div>
    </div>`;
  }

  const sides = ['w', 'b'];
  const columns = (render) => sides.map(render).join('');
  const pawn = `<svg viewBox="0 0 64 72" aria-hidden="true">
    <path fill="#aaa8a5" d="M22 24a13 13 0 1 1 20 0c0 3 6 4 6 8 0 2-2 3-6 4 0 13 13 17 13 25 0 8-46 8-46 0 0-8 13-12 13-25-4-1-6-2-6-4 0-4 6-5 6-8Z"/>
    <path fill="#888683" d="M35 3q12 11 0 21l8 6q-8 5-23 4l13 3c1 12-6 21-19 18-22 17 40 14 41 6 0-8-13-12-13-25 13-3 1-9 0-12Q51 9 35 3Z"/>
    <ellipse fill="#d5d3d0" cx="26" cy="12" rx="4" ry="7" transform="rotate(36 26 12)"/></svg>`;

  function cardsHtml() {
    const winner = rawResult() === '1-0' ? 'w' : rawResult() === '0-1' ? 'b' : null;
    const name = (side) => {
      const rating = playerRating(side);
      const title = `${playerName(side)}${rating == null ? '' : ` (${rating})`}`;
      return `<span class="ccr-name" title="${esc(title)}">${esc(playerName(side))}</span>`;
    };
    const avatar = (side) => `<span class="ccr-avatar${side === winner ? ' winner' : ''}"
      title="${side === 'w' ? 'White' : 'Black'}${side === winner ? ' · Winner' : ''}">${pawn}</span>`;
    const score = (format) => columns((side) => {
      const acc = accuracyOf(side);
      return `<b class="ccr-score ${side}">${acc == null ? '–' : format(acc)}</b>`;
    });
    return `<div class="ccr-players ccr-grid">
      <span></span>${columns(name)}
      <span>Players</span>${columns(avatar)}
      <span>Accuracy</span>${score((a) => a.toFixed(1))}
      <span title="Estimated from accuracy">Game Rating</span>${score(estRating)}
    </div>`;
  }

  // The display icons are independent of the classifier's portable text symbols.
  const glyphs = {
    best: 'M12 1 15 8.3 23 9 17 14.3 18.8 22 12 17.8 5.2 22 7 14.3 1 9 9 8.3Z',
    book: 'M1 4Q6 2 11.3 5V21Q6 18 1 19ZM23 4Q18 2 12.7 5V21Q18 18 23 19Z',
    excellent: 'M2 10H6V21H2ZM7 10Q12 6 12 2C16 1 16 5 15 9H20Q23 9 22 12L20 19Q20 21 17 21H11L7 20Z',
    good: 'M1 12 5 8 10 13 19 3 23 7 10 21Z',
    miss: 'M3 7 7 3 12 8 17 3 21 7 16 12 21 17 17 21 12 16 7 21 3 17 8 12Z',
  };
  function classIcon(key, title = '') {
    const label = state.labels[key];
    if (!label) return '<span class="ccr-empty" title="No moves in this group">–</span>';
    const icon = glyphs[key]
      ? `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${glyphs[key]}"/></svg>`
      : label.sym;
    return `<span class="ccr-icon" style="background:${label.color}" title="${esc(title || label.label)}">${icon}</span>`;
  }

  // Local estimates only. Phase comes from the opening book and remaining
  // non-pawn material. Checks, promotions and captures form a separate sample.
  function groupMoves() {
    const values = { q: 9, r: 5, b: 3, n: 3 };
    const fen = state.payload?.pgn?.match(/^\[FEN "([^ ]+)/m)?.[1];
    let material = fen ? [...fen.toLowerCase()].reduce((s, p) => s + (values[p] || 0), 0) : 62;
    const groups = { Opening: [], Tactics: [], Strategy: [], Endgame: [] };
    state.marks.forEach((move, i) => {
      const tactical = move.captured || /[x+#=]/.test(move.san || '');
      if (tactical) groups.Tactics.push(move);
      if (material <= 20) groups.Endgame.push(move);
      else if (!fen && (i < 16 || move.opening)) groups.Opening.push(move);
      else if (!tactical) groups.Strategy.push(move);
      material -= values[move.captured] || 0;
      material += values[move.uci?.[4]] || 0;
    });
    return groups;
  }

  function advancedHtml() {
    const groups = groupMoves();
    const grade = (loss) => loss < 1 ? 'best' : loss < 3.5 ? 'excellent' :
      loss < 7 ? 'good' : loss < 10 ? 'inaccuracy' : loss < 20 ? 'mistake' : 'blunder';
    const details = [];
    const rows = Object.entries(groups).map(([name, moves]) => {
      const numbers = [];
      const icons = columns((side) => {
        const sample = moves.filter((m) => m.color === side);
        const loss = sample.length ? sample.reduce((n, m) => n + m.loss, 0) / sample.length : null;
        const value = loss == null ? '–' : `${loss.toFixed(1)}%`;
        numbers.push(`<b>${value}</b>`);
        return classIcon(loss == null ? null : grade(loss), `${playerName(side)} · ${sample.length} moves · ${value} average loss`);
      });
      details.push(`<span>${name}</span>${numbers.join('')}`);
      return `<span>${name}</span>${icons}`;
    }).join('');
    return `<section class="ccr-advanced">
      <h3>Advanced Stats</h3>
      <div class="ccr-grid">${rows}</div>
      <button class="ccr-more" type="button" aria-expanded="false" aria-controls="ccr-extra">${chartIcon}<span>View All Stats</span></button>
      <div id="ccr-extra" hidden>
        <div class="ccr-grid"><span>Avg. win % lost</span><b>White</b><b>Black</b>
        ${details.join('')}<span>All moves</span>${columns((side) => `<b>${avgLossOf(side)?.toFixed(1) ?? '–'}%</b>`)}</div>
        <p>Estimated from win probability lost per move. Tactics includes captures, checks and promotions. A dash means no moves in that group.</p>
        ${clockHtml()}
      </div>
    </section>`;
  }

  function classesHtml() {
    const white = countsFor('w');
    const black = countsFor('b');
    const rows = CLASS_ORDER.map((key) => {
      const label = state.labels[key];
      if (!label) return '';
      return `<div class="ccr-cls" style="color:${label.color}">
        <span>${esc(label.label)}</span>
        <b title="White">${white[key] || 0}</b>${classIcon(key)}<b title="Black">${black[key] || 0}</b>
      </div>`;
    }).join('');
    return `<section class="ccr-classes" aria-label="Move quality, White and Black">${rows}</section>`;
  }

  function footHtml() {
    const depth = state.depth || 17;
    const n = state.marks ? state.marks.length : 0;
    return `<div class="ccr-foot"><span>${n} plies · depth ${depth}<br>Stockfish 17 lite · local</span><button type="button" aria-pressed="${state.showArrow}" class="ccr-arrow-toggle${state.showArrow ? '' : ' off'}" title="Show the engine's top 2 moves as arrows on the board">Best arrows</button></div>`;
  }

  const BAD = ['inaccuracy', 'miss', 'mistake', 'blunder'];

  function clockBuckets() {
    const { times, marks } = state;
    if (!times || !marks) return null;

    const me = state.payload && state.payload.bottomColor === 'b' ? 'b' : 'w';
    const buckets = [
      { label: 'under 5s', min: 0, max: 5 },
      { label: '5–15s', min: 5, max: 15 },
      { label: 'over 15s', min: 15, max: Infinity },
    ];

    const rows = buckets.map((b) => {
      let n = 0;
      let bad = 0;
      let loss = 0;
      marks.forEach((m, i) => {
        if (m.color !== me) return;
        const t = times[i];
        if (t == null || t < b.min || t >= b.max) return;
        n++;
        loss += m.loss || 0;
        if (BAD.includes(m.cls)) bad++;
      });
      return { ...b, n, bad, avg: n ? loss / n : 0 };
    });

    const total = rows.reduce((a, r) => a + r.n, 0);
    if (!total) return null;
    return { rows, fast: rows[0], slow: rows[2] };
  }

  // The differentiator, on the page: what the clock is costing you.
  function clockHtml() {
    const stats = clockBuckets();
    if (!stats) return `<div class="ccr-clock"></div>`;

    const used = stats.rows.filter((r) => r.n >= 2);
    let html;
    if (used.length >= 2) {
      const worst = used.reduce((a, b) => (b.avg > a.avg ? b : a));
      const best = used.reduce((a, b) => (b.avg < a.avg ? b : a));
      const clear = worst.avg >= 2 && worst.avg > best.avg * 1.5;

      if (!clear) {
        html =
          `<b>Clock:</b> your bad moves are spread evenly across the clock — ` +
          `speed wasn't the leak in this game.`;
      } else if (worst === stats.fast) {
        html =
          `<b>Clock:</b> you lose <b>${worst.avg.toFixed(1)}%</b> per move when you ` +
          `move in ${worst.label}, vs <b>${best.avg.toFixed(1)}%</b> when you ` +
          `take your time. Speed is your leak.`;
      } else {
        html =
          `<b>Clock:</b> your worst moves land in the <b>${worst.label}</b> bracket — ` +
          `<b>${worst.avg.toFixed(1)}%</b> lost per move there, ${best.avg.toFixed(1)}% ` +
          `in the ${best.label} bracket.`;
      }
    } else {
      html = `<b>Clock:</b> not enough timed moves to judge how the clock affects you.`;
    }
    const peak = Math.max(1, ...stats.rows.map((r) => r.avg));
    const bars = stats.rows.map((r) => {
      const pct = r.n ? Math.max(4, (r.avg / peak) * 100) : 0;
      const col = r.avg > peak * 0.66 ? '#fa412d' : r.avg > peak * 0.33 ? '#f7c631' : '#81b64c';
      return `<div class="ccr-cb" title="${r.n} move${r.n === 1 ? '' : 's'} ${r.label} · ${r.bad} bad">
        <span>${r.label.replace('under ', '<').replace('over ', '>')}</span>
        <div class="track"><i style="width:${pct}%;background:${col}"></i></div>
        <em>${r.n ? r.avg.toFixed(1) + '%' : '–'}</em>
      </div>`;
    }).join('');
    return `<div class="ccr-clock on">${html}<div class="ccr-cbars">${bars}</div></div>`;
  }

  function decorate() {
    if (!state.marks || !state.labels) return;
    const nodes = moveNodes();
    if (!nodes.length) return;

    nodes.forEach((node, order) => {
      const mark = state.marks[plyIndex(node, order)];
      if (!mark) return;
      const label = state.labels[mark.cls];
      if (!label) return;

      let dot = node.querySelector(':scope > .ccr-mark');
      if (!dot) {
        dot = document.createElement('span');
        dot.className = 'ccr-mark';
        node.appendChild(dot);
      }
      if (dot.dataset.cls === mark.cls) return;   // already correct
      dot.dataset.cls = mark.cls;
      dot.style.background = label.color;
      dot.style.fontSize = label.sym.length > 1 ? '7px' : '9px';
      dot.textContent = label.sym;
      const lost = Number.isFinite(mark.loss) ? mark.loss.toFixed(1) : '0.0';
      dot.title = `${label.label} — ${lost}% win chance lost`;
    });
  }

  /* ------------------------------------------------------- board badge --- */

  // chess.com's board, plus the plain div the test harness uses.
  function boardEl() {
    return document.querySelector('wc-chess-board, chess-board, #board-single, .cc-board');
  }

  // Orientation signals, most live first: the board's own flipped class /
  // game options (reflects a manual flip on the analysis page), then the
  // colour captured with the game payload.
  function boardFlipped(board) {
    if (board) {
      if (board.classList.contains('flipped')) return true;
      if (board.classList.contains('orientation-black')) return true;
      const anc = board.closest && board.closest('.flipped, .orientation-black');
      if (anc) return true;
      try {
        const g = board.game;
        const opts = g && typeof g.getOptions === 'function' ? g.getOptions() : null;
        if (opts && typeof opts.flipped === 'boolean') return opts.flipped;
      } catch (_) { /* cross-world shapes differ; fall through */ }
    }
    const p = state.payload || {};
    return p.bottomColor === 'b';
  }

  // Square → 0..7 grid position, from the side at the bottom of the board.
  function squareXY(square, flipped) {
    const file = square.charCodeAt(0) - 97;          // a..h → 0..7
    const rank = Number(square[1]) - 1;              // 1..8 → 0..7
    return {
      x: flipped ? 7 - file : file,
      y: flipped ? rank : 7 - rank,
    };
  }

  // The overlay lives directly on <body> (position:fixed, sized from the
  // board's rect on every paint). Appending inside wc-chess-board doesn't
  // survive: the component re-renders its children on moves and may not
  // project light-DOM children at all.
  let boardLayerWired = false;
  let boardResizeObs = null;
  let observedBoard = null;

  function ensureBoardLayer() {
    let layer = document.getElementById('ccr-board-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'ccr-board-layer';
      layer.innerHTML =
        '<svg class="ccr-best-arrow second" style="display:none" aria-hidden="true">' +
        '<line class="shaft"/><polygon class="head"/></svg>' +
        '<svg class="ccr-best-arrow" style="display:none" aria-hidden="true">' +
        '<line class="shaft"/><polygon class="head"/></svg>' +
        '<div class="ccr-badge off"></div>';
    } else {
      // A layer left by the previous content script can lack the second
      // arrow SVG; add whichever piece is missing before painting.
      if (!layer.querySelector('.ccr-best-arrow.second')) {
        layer.insertAdjacentHTML('afterbegin',
          '<svg class="ccr-best-arrow second" style="display:none" aria-hidden="true">' +
          '<line class="shaft"/><polygon class="head"/></svg>');
      }
      if (!layer.querySelector('.ccr-best-arrow:not(.second)')) {
        const badge = layer.querySelector('.ccr-badge');
        const html = '<svg class="ccr-best-arrow" style="display:none" aria-hidden="true">' +
          '<line class="shaft"/><polygon class="head"/></svg>';
        if (badge) badge.insertAdjacentHTML('beforebegin', html);
        else layer.insertAdjacentHTML('beforeend', html);
      }
      if (!layer.querySelector('.ccr-badge')) {
        layer.insertAdjacentHTML('beforeend', '<div class="ccr-badge off"></div>');
      }
    }
    if (layer.parentElement !== document.body) document.body.appendChild(layer);
    if (!boardLayerWired) {
      boardLayerWired = true;
      window.addEventListener('resize', () => paintBoardIcon(), { passive: true });
      window.addEventListener('scroll', () => paintBoardIcon(), { passive: true, capture: true });
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', () => paintBoardIcon(), { passive: true });
        window.visualViewport.addEventListener('scroll', () => paintBoardIcon(), { passive: true });
      }
      if (typeof ResizeObserver !== 'undefined') {
        boardResizeObs = new ResizeObserver(() => paintBoardIcon());
      }
    }
    return layer;
  }

  function removeBoardLayer() {
    const layer = document.getElementById('ccr-board-layer');
    if (layer) layer.remove();
    if (boardResizeObs && observedBoard) boardResizeObs.unobserve(observedBoard);
    observedBoard = null;
  }

  // chess.com-style arrow for an engine move from the position on screen:
  // a thick translucent shaft from the origin square's centre to a triangular
  // head at the target square, like their right-click-drag arrows. Knight
  // moves are straight centre-to-centre, exactly like theirs. `scale` sizes
  // the second line down so both arrows stay readable where they overlap.
  function paintBestArrow(layer, board, r, bestUci, selector, scale = 1) {
    const svg = layer.querySelector(selector || '.ccr-best-arrow:not(.second)');
    if (!svg) return;
    const hide = () => { svg.style.display = 'none'; };
    if (!bestUci || !/^[a-h][1-8][a-h][1-8]/.test(bestUci)) return hide();
    const from = bestUci.slice(0, 2);
    const to = bestUci.slice(2, 4);
    if (from === to) return hide();

    const flipped = boardFlipped(board);
    const sqW = r.width / 8;
    const sqH = r.height / 8;
    const centre = (sq) => {
      const { x, y } = squareXY(sq, flipped);
      return [(x + 0.5) * sqW, (y + 0.5) * sqH];
    };
    const [x1, y1] = centre(from);
    const [x2, y2] = centre(to);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (!len) return hide();
    const ux = dx / len;
    const uy = dy / len;
    const sq = (sqW + sqH) / 2;
    // Tip just short of the target centre; head base behind it.
    const tipX = x2 - ux * sq * 0.08;
    const tipY = y2 - uy * sq * 0.08;
    const headLen = sq * 0.44 * scale;
    const headHalf = sq * 0.23 * scale;
    const baseX = tipX - ux * headLen;
    const baseY = tipY - uy * headLen;

    svg.style.display = 'block';
    svg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
    const shaft = svg.querySelector('.shaft');
    const head = svg.querySelector('.head');
    const set = (el, k, v) => { if (el.getAttribute(k) !== v) el.setAttribute(k, v); };
    set(shaft, 'x1', x1.toFixed(1));
    set(shaft, 'y1', y1.toFixed(1));
    set(shaft, 'x2', (baseX + ux * sq * 0.06).toFixed(1));
    set(shaft, 'y2', (baseY + uy * sq * 0.06).toFixed(1));
    set(shaft, 'stroke-width', Math.max(2.5, sq * 0.27 * scale).toFixed(1));
    set(head, 'points',
      `${tipX.toFixed(1)},${tipY.toFixed(1)} ` +
      `${(baseX - uy * headHalf).toFixed(1)},${(baseY + ux * headHalf).toFixed(1)} ` +
      `${(baseX + uy * headHalf).toFixed(1)},${(baseY - ux * headHalf).toFixed(1)}`);
  }

  // Draw the badge for the move the panel is currently sitting on, plus the
  // best-move arrow for the position shown. Called from markCur(), which
  // already runs on every seek, click and repaint, and from
  // resize/scroll/board-resize handlers so the fixed overlay tracks the board.
  function paintBoardIcon() {
    if (!state.marks) return;
    const board = boardEl();
    const layer = ensureBoardLayer();
    const badge = layer.querySelector('.ccr-badge');
    if (!badge) return;

    if (!board) { layer.style.display = 'none'; return; }
    const r = board.getBoundingClientRect();
    if (!r.width || !r.height) { layer.style.display = 'none'; return; }
    if (boardResizeObs && observedBoard !== board) {
      if (observedBoard) boardResizeObs.unobserve(observedBoard);
      boardResizeObs.observe(board);
      observedBoard = board;
    }

    const mark = state.cur > 0 ? state.marks[state.cur - 1] : null;
    const label = mark && state.labels && state.labels[mark.cls];
    const hasBadge = !!(mark && label && mark.to);
    const ev = state.evals && state.evals[state.cur];
    const best = state.showArrow && ev && ev.best ? ev.best : null;
    const best2 = state.showArrow && ev && ev.best2 && ev.best2 !== best ? ev.best2 : null;
    if (!hasBadge && !best && !best2) {
      if (!badge.classList.contains('off')) badge.classList.add('off');
      layer.querySelectorAll('.ccr-best-arrow').forEach((svg) => { svg.style.display = 'none'; });
      layer.style.display = 'none';
      return;
    }

    // Pin the layer exactly over the board, in viewport pixels.
    layer.style.display = 'block';
    layer.style.left = `${r.left}px`;
    layer.style.top = `${r.top}px`;
    layer.style.width = `${r.width}px`;
    layer.style.height = `${r.height}px`;

    // Second line first (smaller, amber), then the top move on top — so a
    // played move graded "best" is usually sitting on one of the two arrows.
    if (best2) paintBestArrow(layer, board, r, best2, '.ccr-best-arrow.second', 0.78);
    else {
      const svg = layer.querySelector('.ccr-best-arrow.second');
      if (svg) svg.style.display = 'none';
    }
    if (best) paintBestArrow(layer, board, r, best);
    else {
      const svg = layer.querySelector('.ccr-best-arrow:not(.second)');
      if (svg) svg.style.display = 'none';
    }

    if (!hasBadge) {
      if (!badge.classList.contains('off')) badge.classList.add('off');
      return;
    }
    const { x, y } = squareXY(mark.to, boardFlipped(board));
    const sqW = r.width / 8;
    const sqH = r.height / 8;
    // Top-right of the destination square, inset from the corner so the
    // badge stays inside the board even on edge squares.
    const px = (x + 0.79) * sqW;
    const py = (y + 0.21) * sqH;
    const size = Math.max(14, Math.round(sqW * 0.4));
    const left = `${px.toFixed(1)}px`;
    const top = `${py.toFixed(1)}px`;
    const wh = `${size}px`;
    const font = `${Math.max(8, Math.round(size * (label.sym.length > 1 ? 0.42 : 0.55)))}px`;

    if (badge.style.left !== left) badge.style.left = left;
    if (badge.style.top !== top) badge.style.top = top;
    if (badge.style.width !== wh) badge.style.width = wh;
    if (badge.style.height !== wh) badge.style.height = wh;
    if (badge.style.fontSize !== font) badge.style.fontSize = font;
    if (badge.style.getPropertyValue('--ccr-c') !== label.color) {
      badge.style.setProperty('--ccr-c', label.color);
    }
    if (badge.textContent !== label.sym) badge.textContent = label.sym;
    if (badge.dataset.cls !== mark.cls) {
      badge.dataset.cls = mark.cls;
      badge.title = `${label.label} — ${Number.isFinite(mark.loss) ? mark.loss.toFixed(1) : '0.0'}% win chance lost`;
    }
    if (badge.classList.contains('off')) badge.classList.remove('off');
  }

  /* ------------------------------------------------------- eval + graph --- */

  function updateEvalBar(el, ply = state.cur) {
    const ev = (state.evals && state.evals[ply]) || { win: 50, text: '0.0' };
    const fill = el.querySelector('.ccr-evalfill');
    const txt = el.querySelector('.ccr-evaltxt b');
    const width = Math.max(0, Math.min(100, ev.win)) + '%';
    if (fill && fill.style.width !== width) fill.style.width = width;
    setText(txt, ev.text || '0.0');
  }

  function plyLabel(ply) {
    if (!ply) return 'Start';
    const m = state.marks && state.marks[ply - 1];
    return `${Math.floor((ply - 1) / 2) + 1}${ply % 2 ? '.' : '...'} ${m ? m.san : ''}`;
  }

  // The inspector follows state.cur (not graph hover previews, which only
  // borrow the eval bar): played move + class + loss + think time on top,
  // and the engine's #1/#2 alternatives for the position *before* that move
  // underneath — i.e. why the move graded the way it did. At the start
  // position there is no played move, so it shows the engine's choices for
  // the initial position instead (the same moves the board arrows point at).
  function updateInspector(el) {
    const box = el && el.querySelector('.ccr-inspect');
    if (!box || !state.marks) return;

    const ply = Math.max(0, Math.min(state.marks.length, state.cur | 0));
    const move = ply > 0 ? state.marks[ply - 1] : null;
    const label = move && state.labels && state.labels[move.cls];
    const before = (state.evals && state.evals[ply > 0 ? ply - 1 : 0]) || null;

    const playedUci = move ? String(move.uci || ((move.from || '') + (move.to || ''))) : '';
    const sameMove = (uci) => !!uci && playedUci.slice(0, 4) === String(uci).slice(0, 4);
    const rank = move && before && playedUci.length >= 4
      ? (sameMove(before.best) ? 1 : sameMove(before.best2) ? 2 : null)
      : null;

    const choice = (n, uci, san, text) => {
      const name = san || uci;
      return name ? `#${n} ${name}${text ? ` (${text})` : ''}` : '';
    };
    const choices = [
      before && choice(1, before.best, before.bestSan, before.bestText || before.text),
      before && choice(2, before.best2, before.best2San, before.best2Text),
    ].filter(Boolean);
    const pv = before && Array.isArray(before.pvSans) ? before.pvSans.slice(0, 5) : [];
    const sub = [
      choices.length ? `${move ? 'Before:' : 'Engine:'} ${choices.join(' · ')}` : '',
      pv.length ? `Line ${pv.join(' ')}` : '',
    ].filter(Boolean).join(' · ');

    const meta = [];
    if (move) {
      meta.push(`loss ${Number.isFinite(move.loss) ? Math.max(0, move.loss).toFixed(1) : '0.0'}%`);
      const t = state.times && state.times[ply - 1];
      if (Number.isFinite(t)) meta.push(`⏱ ${t < 10 ? t.toFixed(1) : Math.round(t)}s`);
      if (rank) meta.push(`played #${rank}`);
    } else {
      meta.push('to move');
    }

    const title = move ? plyLabel(ply) : 'Start position';
    const full = `${title}${label ? ` — ${label.label}` : ''}${sub ? ` · ${sub}` : ''}`;
    const html =
      `<div class="ccr-inspect-top" title="${esc(full)}">` +
      `<span class="ccr-inspect-move">${esc(title)}</span>` +
      (label ? `<span class="ccr-inspect-cls" style="background:${esc(label.color)}">${esc(label.sym)} ${esc(label.label)}</span>` : '') +
      `<span class="ccr-inspect-meta">${esc(meta.join(' · '))}</span></div>` +
      (sub ? `<div class="ccr-inspect-sub" title="${esc(full)}">${esc(sub)}</div>` : '');
    setHtml(box, html);
  }

  function drawGraph(el) {
    const cv = el.querySelector('.ccr-graph');
    const evals = state.evals;
    if (!cv || !evals || !evals.length || el.hidden) return;

    const w = cv.clientWidth || 300;
    const h = cv.clientHeight || 88;
    const dpr = window.devicePixelRatio || 1;

    // Resizing a canvas clears it, so only do it when the size actually moved.
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (cv.width !== pw || cv.height !== ph) {
      cv.width = pw;
      cv.height = ph;
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const n = evals.length - 1;
    const x = (i) => (n ? (i / n) * w : 0);
    const y = (win) => h - (win / 100) * h;

    cv.setAttribute('aria-valuenow', String(state.cur));
    cv.setAttribute('aria-valuetext', `${plyLabel(state.cur)} · ${evals[state.cur]?.text || '–'}`);
    ctx.fillStyle = '#4b4a49';
    ctx.fillRect(0, 0, w, h);
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(0, y(evals[0]?.win ?? 50));
    for (let i = 1; i <= n; i++) {
      const mid = (x(i - 1) + x(i)) / 2;
      const prev = y(evals[i - 1]?.win ?? 50);
      const next = y(evals[i]?.win ?? 50);
      ctx.bezierCurveTo(mid, prev, mid, next, x(i), next);
    }
    ctx.lineTo(w, h);
    ctx.fillStyle = '#fff';
    ctx.fill();
    ctx.fillStyle = 'rgba(147,146,144,.58)';
    ctx.fillRect(0, Math.round(h / 2) - 1, w, 2);

    const radius = Math.max(2.4, Math.min(5, w / 105, w / Math.max(1, n) * .48));
    state.marks.forEach((m, i) => {
      if (!BAD.includes(m.cls) && !['brilliant', 'great', 'book'].includes(m.cls)) return;
      if (m.cls === 'book' && state.marks[i + 1]?.cls === 'book') return;
      const ev = evals[i + 1];
      if (!ev) return;
      ctx.beginPath();
      ctx.arc(x(i + 1), y(ev.win), radius, 0, Math.PI * 2);
      ctx.fillStyle = m.cls === 'great' ? '#008cc5' : state.labels[m.cls].color;
      ctx.fill();
    });
    if (state.cur > 0 && state.cur < n) {
      ctx.fillStyle = 'rgba(136,136,135,.85)';
      ctx.fillRect(x(state.cur) - 1, 0, 2, h);
    }
  }

  function wireGraph(el) {
    const cv = el.querySelector('.ccr-graph');
    const tip = el.querySelector('.ccr-tip');
    if (!cv || !tip) return;

    let dragging = false;

    const plyFromEvent = (e) => {
      const r = cv.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 1)));
      const total = state.marks ? state.marks.length : 0;
      return Math.round(pct * total);
    };

    const showTip = (e) => {
      if (!state.evals || !state.evals.length) return;
      const ply = plyFromEvent(e);
      const ev = state.evals[ply];
      setText(tip, ev?.text || '–');
      const r = cv.getBoundingClientRect();
      const px = e.clientX - r.left;
      const flip = px > r.width - 85;
      tip.classList.toggle('flip', flip);
      tip.style.left = `${px + (flip ? -10 : 10)}px`;
      tip.style.top = `${Math.max(18, Math.min(r.height - 18, (1 - (ev?.win ?? 50) / 100) * r.height))}px`;
      tip.classList.add('on');
      updateEvalBar(el, ply);
    };

    const seek = (ply) => {
      el.querySelector('.ccr-inspect').hidden = false;
      state.cur = Math.max(0, Math.min(state.marks ? state.marks.length : 0, ply));
      drawGraph(el);
      updateEvalBar(el);
      updateInspector(el);
      markCur(el);
      goToBoard(state.cur);
    };

    cv.addEventListener('keydown', (e) => {
      const next = { ArrowRight: state.cur + 1, ArrowLeft: state.cur - 1, End: state.marks.length, Home: 0 };
      if (!Object.hasOwn(next, e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      seek(next[e.key]);
    });
    cv.addEventListener('pointerdown', (e) => {
      dragging = true;
      try { cv.setPointerCapture(e.pointerId); } catch (_) {}
      showTip(e);
      seek(plyFromEvent(e));
    });

    cv.addEventListener('pointermove', (e) => {
      showTip(e);
      if (dragging) seek(plyFromEvent(e));
    });

    const end = (e) => {
      dragging = false;
      if (e && e.pointerId != null && cv.hasPointerCapture && cv.hasPointerCapture(e.pointerId)) {
        try { cv.releasePointerCapture(e.pointerId); } catch (_) {}
      }
      updateEvalBar(el);
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('pointerleave', () => {
      if (!dragging) {
        tip.classList.remove('on');
        updateEvalBar(el);
      }
    });
  }

  function markCur(el) {
    const nodes = moveNodes();
    nodes.forEach((node, order) => {
      const on = plyIndex(node, order) === state.cur - 1 && state.cur > 0;
      node.classList.toggle('ccr-cur', on);
    });
    paintBoardIcon();
  }

  // Follow chess.com's own navigation. Their current-move marker has been
  // `.selected` in some builds and other things in others, so check every
  // plausible signal: classes on the node, ARIA current/selected, a marker
  // on a child element, or a selected parent row.
  const navGuardStale = []; // {ply, until} — after a keyboard/button
                            // fallback, DOM syncs still reporting any of
                            // these pre-fallback plys are chess.com's
                            // marker lagging ours; let other plys through
                            // (user clicked a move)
  function setCur(el, ply) {
    if (!state.marks) return false;
    const next = Math.max(0, Math.min(state.marks.length, ply | 0));
    if (next === state.cur) return false;
    state.cur = next;
    drawGraph(el);
    updateEvalBar(el);
    updateInspector(el);
    markCur(el);
    return true;
  }

  function selectedNodePly(nodes) {
    const marked = (n) =>
      n.classList.contains('selected') ||
      n.classList.contains('current') ||
      n.classList.contains('active') ||
      n.classList.contains('highlight') ||
      (n.hasAttribute('aria-current') && n.getAttribute('aria-current') !== 'false') ||
      n.getAttribute('aria-selected') === 'true' ||
      (n.dataset && n.dataset.selected === 'true');
    const direct = nodes.find(marked);
    if (direct) return plyIndex(direct, nodes.indexOf(direct)) + 1;
    for (const n of nodes) {
      if (n.querySelector('.selected,.current,[aria-current]:not([aria-current="false"])')) {
        return plyIndex(n, nodes.indexOf(n)) + 1;
      }
      let p = n.parentElement;
      for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
        if (p.classList.contains('selected') || p.classList.contains('current')) {
          return plyIndex(n, nodes.indexOf(n)) + 1;
        }
      }
    }
    return null;
  }

  function syncCur(el) {
    if (!el || !state.marks) return;
    const ply = selectedNodePly(moveNodes());
    if (ply == null) return;
    const now = Date.now();
    for (let i = navGuardStale.length - 1; i >= 0; i--) {
      if (navGuardStale[i].until < now) navGuardStale.splice(i, 1);
    }
    if (ply !== state.cur && navGuardStale.some((g) => g.ply === ply)) return;
    setCur(el, ply);
  }

  // Ask chess.com to show that move: click its own move node, so its board,
  // eval and move list all stay in sync with ours.
  function goToBoard(ply) {
    if (ply <= 0) return;
    const nodes = moveNodes();
    const node = nodes.find((n, i) => plyIndex(n, i) === ply - 1);
    if (!node) return;
    try { node.click(); } catch (_) {}
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ------------------------------------------------------------- analysis --- */

  // A finished game never changes, so a cached report is always valid.
  async function cachedAnalysis(id) {
    try {
      const key = 'game_' + id;
      const store = await chrome.storage.local.get(key);
      const a = store[key] && store[key].analysis;
      // Older rulesets (SF19, then the SF17 hybrid) are stale: their evals
      // and classes don't match the current WintrChess-exact grading.
      if (!a || a.engine !== 'sf17-wintr5' || !Array.isArray(a.marks) || !Array.isArray(a.evals)) return null;
      return a.marks.length ? a : null;
    } catch (_) {
      return null;
    }
  }

  async function start(payload) {
    const myKey = state.key;
    state.payload = payload;
    state.status = 'waiting';
    state.marks = null;
    state.labels = null;
    state.evals = null;
    state.accuracy = null;
    state.times = normalizeTimes(payload.moveTimestamps);
    state.done = 0;
    state.total = 0;
    state.error = null;
    paint();

    const cached = await cachedAnalysis(payload.id);
    if (state.key !== myKey) return;   // user switched games mid-start
    if (cached) {
      state.status = 'done';
      state.marks = cached.marks;
      state.labels = LABELS;
      state.evals = cached.evals;
      state.accuracy = cached.accuracy || null;
      if (cached.depth) state.depth = cached.depth;
      state.cur = cached.marks.length;
      paint();
      return;
    }

    try {
      await chrome.storage.local.set({ ['game_' + payload.id]: { ...payload, ts: Date.now() } });
    } catch (_) { /* storage full */ }

    if (state.key !== myKey) return;
    if (!alive()) return;
    state.pendingPgn = payload.pgn;
    try {
      chrome.runtime.sendMessage({ type: 'analyze', pgn: payload.pgn, depth: 17 }).catch(() => {});
    } catch (_) { /* extension reloaded */ }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    // A result for a game the user has already navigated away from must not
    // paint onto the current one: the offscreen document echoes the PGN it
    // analysed, and we only accept the one we asked for.
    if (
      (msg.type === 'analysis-progress' || msg.type === 'analysis-done' || msg.type === 'analysis-error') &&
      msg.pgn && msg.pgn !== state.pendingPgn
    ) return;

    if (msg.type === 'analysis-progress') {
      state.status = 'analyzing';
      state.done = msg.done;
      state.total = msg.total;
      paint();
    } else if (msg.type === 'analysis-done') {
      state.status = 'done';
      state.marks = msg.marks;
      state.labels = msg.labels;
      state.evals = msg.evals;
      state.accuracy = msg.accuracy;
      if (msg.depth) state.depth = msg.depth;
      state.cur = msg.marks.length;      // sit on the final position
      paint();

      // Cache the result so a reload shows the report without re-running
      // Stockfish for the same game.
      if (state.payload) {
        const key = 'game_' + state.payload.id;
        try {
          chrome.storage.local.set({
            [key]: {
              ...state.payload,
              analysis: {
                marks: msg.marks,
                evals: msg.evals,
                accuracy: msg.accuracy,
                result: msg.result,
                depth: msg.depth || 17,
                engine: msg.engine || 'sf17-wintr5',
                ts: Date.now(),
              },
              ts: Date.now(),
            },
          });
        } catch (_) { /* storage full or extension reloaded */ }
      }
    } else if (msg.type === 'analysis-error') {
      state.status = 'error';
      state.error = msg.message;
      state.lastErrorAt = Date.now();
      paint();
    } else if (msg.type === 'focus-panel') {
      if (state.status !== 'idle') {
        ensureSummary();
        selectReview(true);
        tabs?.panel.focus();
      }
    }
  });

  /* -------------------------------------------------------------- monitor --- */

  let busy = false;
  let nullTicks = 0;   // consecutive ticks where the board gave no PGN yet

  // Tell the offscreen document to stop work on the game we're leaving.
  function cancelAnalysis() {
    if (!state.pendingPgn) return;
    try {
      chrome.runtime.sendMessage({ type: 'analyze-cancel', pgn: state.pendingPgn }).catch(() => {});
    } catch (_) { /* extension reloaded */ }
  }

  function resetState() {
    state.status = 'idle';
    state.marks = null;
    state.labels = null;
    state.evals = null;
    state.accuracy = null;
    state.times = null;
    state.cur = 0;
    state.error = null;
    state.pendingPgn = null;
  }

  // Full clear for a game switch: stop the engine, drop the state, and take
  // every piece of our UI off the page (panel, move-list dots, current-move
  // outline, board badge) so nothing from the old game lingers.
  function clearReview() {
    cancelAnalysis();
    resetState();
    reviewOpen = false;
    unmountTab();
    document.querySelectorAll('.ccr-mark').forEach((d) => d.remove());
    document.querySelectorAll('.ccr-cur').forEach((n) => n.classList.remove('ccr-cur'));
    removeBoardLayer();
  }

  // Works on game pages and on /analysis (where there is no game id in the URL,
  // so the PGN itself is the identity).
  async function tick() {
    if (!alive()) { clearInterval(timer); clearReview(); return; }
    if (busy) return;
    if (!document.querySelector('wc-chess-board, chess-board') && !listContainer()) {
      if (state.key) { state.key = null; clearReview(); }
      return;
    }

    busy = true;
    try {
      const fromBoard = await boardPgn();
      const pgn = fromBoard && fromBoard.pgn;
      if (!pgn) {
        // Board present but no PGN yet: usually a navigation in flight.
        // Only clear after two misses in a row, so a slow board load on
        // the *same* game doesn't cancel a perfectly good analysis.
        if (state.key && ++nullTicks >= 2) { state.key = null; nullTicks = 0; clearReview(); }
        return;
      }
      nullTicks = 0;

      const cur = gameId();
      const key = cur ? 'id:' + cur.id : 'pgn:' + stableId(pgn);

      // chess.com is a SPA: another game reuses the tab. Stop the old
      // analysis and wipe its UI before anything else happens.
      if (!isFinished(pgn)) {
        if (state.key) { state.key = null; clearReview(); }
        return;
      }
      if (state.key !== key) {
        state.key = key;
        clearReview();
      } else if (state.status === 'done') {
        paint();          // already reviewed; just re-apply after a re-render
        return;
      } else if (state.status === 'error') {
        // Don't wedge on a failed analysis forever: retry after a pause.
        if (Date.now() - state.lastErrorAt < 20000) return;
        resetState();
      } else if (state.status !== 'idle') {
        return;           // waiting / analyzing: leave it alone
      }

      const payload = await collect();
      if (!isFinished(payload.pgn)) return;
      if (state.key !== key) return;   // navigated away while collecting
      start(payload);
    } finally {
      busy = false;
    }
  }

  // chess.com re-renders the sidebar constantly; re-apply our dots when it does.
  // Class attributes are watched too, so a manual board flip (which only
  // toggles a `flipped` class) repaints the badge on the mirrored square.
  let pending = null;
  new MutationObserver(() => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      if (state.status !== 'idle') paint();
    }, 150);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

  // Follow chess.com's own move navigation (arrow keys and its prev/next
  // buttons), not just clicks on our graph. First try to read their
  // selected-node marker; if they never expose one, fall back to applying
  // the same step ourselves after a short grace period.
  let navToken = 0;
  function scheduleDomSync() {
    for (const ms of [60, 180, 320]) {
      setTimeout(() => {
        const el = document.getElementById('ccr-sum');
        if (el && state.marks) syncCur(el);
      }, ms);
    }
  }
  function followNav(step) {
    if (!state.marks) return;
    const before = state.cur;
    const token = ++navToken;
    scheduleDomSync();
    setTimeout(() => {
      if (token !== navToken || !state.marks || state.cur !== before) return;
      const el = document.getElementById('ccr-sum');
      if (!el) return;
      const target = step === 'home' ? 0 : step === 'end' ? state.marks.length : before + step;
      if (setCur(el, target)) {
        navGuardStale.push({ ply: before, until: Date.now() + 2500 });
      }
    }, 380);
  }

  window.addEventListener('keydown', (e) => {
    if (!state.marks || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    const tag = t && t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t?.isContentEditable || t?.closest?.('#ccr-sum')) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') followNav(1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') followNav(-1);
    else if (e.key === 'Home') followNav('home');
    else if (e.key === 'End') followNav('end');
  }, true);

  document.addEventListener('click', (e) => {
    if (!state.marks) return;
    if (e.target.closest && e.target.closest('#ccr-sum')) return;  // our own panel (graph, toggle)
    scheduleDomSync();
    const btn = e.target && e.target.closest ? e.target.closest('button,[role="button"]') : null;
    if (!btn || btn.closest('#ccr-sum')) return;
    const label = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.title || '') +
      ' ' + String(btn.className || '') + ' ' + (btn.id || '')).toLowerCase();
    if (/first|start|begin/.test(label)) followNav('home');
    else if (/last|end/.test(label)) followNav('end');
    else if (/prev|previous|back|left/.test(label)) followNav(-1);
    else if (/next|forward|right/.test(label)) followNav(1);
  }, true);

  const timer = setInterval(tick, 2500);
  tick();
})();
