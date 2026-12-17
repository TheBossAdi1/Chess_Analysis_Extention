// Content script. Finds finished games on chess.com game pages, feeds them
// to the local Stockfish engine and dumps the evals to the console.
//
// v0.1: there is no on-page UI yet — this is the dump tool that proves the
// pipeline works: game discovery → PGN → offscreen engine → results back in
// the tab. The report in the console is what we inspect while building.
//
// Division of labour:
//   content script  → finds the game, stores the session, dumps the evals
//   offscreen doc   → runs Stockfish (the page CSP forbids wasm-eval here)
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

  const isFinished = (pgn) =>
    !!pgn && ((pgn.match(/\[Result "([^"]*)"\]/) || [])[1] || '*') !== '*';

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
      .filter((n) => !n.children.length && SAN_RE.test(nodeSan(n)));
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

  /* ----------------------------------------------------------------- css --- */

  function style() {
    if (document.getElementById('ccr-css')) return;
    const el = document.createElement('style');
    el.id = 'ccr-css';
    el.textContent = `
      #ccr-sum {
        flex: 0 0 auto;
        box-sizing: border-box;
        width: 100%;
        max-width: 100%;
        /* Never eat the whole sidebar: the move list still has to fit. */
        max-height: min(74vh, 860px);
        overflow: auto;
        overscroll-behavior: contain;
        scrollbar-width: thin;
        scrollbar-color: #4a4743 transparent;
        margin: 0 0 8px;
        padding: 9px 11px 11px;
        border: 1px solid #3d3a37;
        border-radius: 8px;
        background: #262522;
        color: #e8e6e3;
        font: 12px/1.4 "Segoe UI", system-ui, sans-serif;
        text-align: left;
      }
      #ccr-sum * { box-sizing: border-box; }

      #ccr-sum .ccr-head { display: flex; align-items: baseline; gap: 8px; }
      #ccr-sum .ccr-title {
        font-weight: 800; letter-spacing: .3px; color: #f5c451;
        text-transform: uppercase; font-size: 10.5px;
      }
      #ccr-sum .ccr-status { color: #9c9a97; font-size: 10.5px; margin-left: auto; }

      #ccr-sum .ccr-result { margin: 6px 0 8px; }
      #ccr-sum .ccr-winner { font-size: 14px; font-weight: 800; line-height: 1.2; }
      #ccr-sum .ccr-sub {
        color: #9c9a97; font-size: 10.5px; margin-top: 2px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }

      /* Player cards side by side: ring on top, name, then stats. Compact
         enough that both fit a narrow sidebar without truncating. */
      #ccr-sum .ccr-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 8px; }
      #ccr-sum .ccr-card {
        display: flex; flex-direction: column; align-items: center; text-align: center;
        gap: 3px; min-width: 0;
        padding: 7px 6px 6px; border-radius: 7px; background: #2c2b28;
      }
      #ccr-sum .ccr-ring {
        position: relative; width: 42px; height: 42px; flex: none; border-radius: 50%;
        background: conic-gradient(var(--col) calc(var(--pct) * 1%), #3d3a37 0);
        display: grid; place-items: center;
      }
      #ccr-sum .ccr-ring::before {
        content: ""; position: absolute; inset: 4px; border-radius: 50%; background: #2c2b28;
      }
      #ccr-sum .ccr-ring span {
        position: relative; font-size: 12px; font-weight: 800; font-variant-numeric: tabular-nums;
      }
      #ccr-sum .ccr-meta { min-width: 0; width: 100%; }
      #ccr-sum .ccr-who {
        display: flex; align-items: baseline; justify-content: center; gap: 5px;
        font-weight: 700; font-size: 11.5px;
        white-space: nowrap; overflow: hidden;
      }
      #ccr-sum .ccr-who span { overflow: hidden; text-overflow: ellipsis; }
      #ccr-sum .ccr-who em {
        font-style: normal; font-weight: 500; color: #9c9a97; font-size: 10px; flex: none;
      }
      #ccr-sum .ccr-stats {
        margin-top: 2px; display: grid; gap: 2px; width: 100%;
        color: #9c9a97; font-size: 9.5px; line-height: 1.3;
      }
      #ccr-sum .ccr-stats > div {
        display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
        padding: 0 2px;
      }
      #ccr-sum .ccr-stats span {
        font-size: 8.5px; text-transform: uppercase; letter-spacing: .4px; color: #8b8884;
      }
      #ccr-sum .ccr-stats b { color: #e8e6e3; font-variant-numeric: tabular-nums; white-space: nowrap; }

      #ccr-sum .ccr-foot {
        margin-top: 8px; padding-top: 6px; border-top: 1px solid #3d3a37;
        color: #7d7a76; font-size: 9.5px;
        display: flex; align-items: center; gap: 6px;
      }
      #ccr-sum .ccr-foot span { margin-left: auto; }
      #ccr-sum .ccr-foot-right { display: flex; align-items: center; gap: 8px; }

      /* Collapse the report when the sidebar needs the room. */
      #ccr-sum.collapsed .ccr-body { display: none; }
      #ccr-sum .ccr-head { cursor: pointer; user-select: none; }
      #ccr-sum .ccr-fold {
        color: #9c9a97; font-size: 9px; line-height: 1;
        transition: transform .15s ease.
      }
      #ccr-sum.collapsed .ccr-fold { transform: rotate(-90deg); }

      /* Eval bar + graph: the scrubber, same idea as chess.com's review. */
      #ccr-sum .ccr-evalwrap { position: relative; }
      #ccr-sum .ccr-evalbar {
        position: relative; height: 14px; border-radius: 3px; overflow: hidden.
        background: #3a3733; border: 1px solid #00000040.
      }
      #ccr-sum .ccr-evalfill {
        position: absolute; left: 0; top: 0; bottom: 0; width: 50%.
        background: #e8e6e3; transition: width .18s ease.
      }
      #ccr-sum .ccr-evaltxt {
        position: absolute; inset: 0; display: grid; place-items: center.
        font-size: 9.5px; font-weight: 800; line-height: 1.
        font-variant-numeric: tabular-nums; pointer-events: none.
      }
      #ccr-sum .ccr-evaltxt b {
        padding: 1px 5px; border-radius: 3px; color: #f2f0ed.
        background: #14130fd0; box-shadow: 0 0 0 1px #00000040.
      }
      #ccr-sum .ccr-graph {
        display: block; width: 100%; height: 52px; margin-top: 5px.
        border-radius: 4px; background: #1c1b19; cursor: pointer; touch-action: none.
      }
      #ccr-sum .ccr-tip {
        position: absolute; top: -2px; transform: translate(-50%, -100%).
        padding: 2px 6px; border-radius: 4px; background: #14130f.
        border: 1px solid #3d3a37; color: #e8e6e3; font-size: 10px.
        white-space: nowrap; opacity: 0; pointer-events: none.
        transition: opacity .1s; z-index: 5.
      }
      #ccr-sum .ccr-tip.on { opacity: 1; }

      /* Current-move inspector: what was played on the position shown, how
         much it cost, how long it took, and what the engine wanted instead. */
      #ccr-sum .ccr-inspect {
        margin-top: 6px; padding: 6px 8px; min-height: 34px.
        border: 1px solid #3d3a37; border-radius: 5px; background: #2b2926.
      }
      #ccr-sum .ccr-inspect-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
      #ccr-sum .ccr-inspect-move { font-weight: 800; font-size: 11px; color: #f2f0ed; white-space: nowrap; }
      #ccr-sum .ccr-inspect-cls {
        display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; flex: none.
        border-radius: 999px; color: #fff; font-size: 9px; font-weight: 800; white-space: nowrap.
      }
      #ccr-sum .ccr-inspect-meta {
        margin-left: auto; color: #cfcdc9; font-size: 9.5px; text-align: right.
        font-variant-numeric: tabular-nums; white-space: nowrap.
      }
      #ccr-sum .ccr-inspect-sub {
        margin-top: 3px; color: #9c9a97; font-size: 10px; line-height: 1.35.
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis.
      }

      /* Classification table: two compact columns (good moves left, the
         rest right), White/Black count columns aligned under the W/B head. */
      #ccr-sum .ccr-cls-head {
        display: flex; align-items: baseline; gap: 8px; margin: 10px 0 4px.
        padding-bottom: 3px; border-bottom: 1px solid #3d3a37.
        color: #9c9a97; font-size: 9.5px; text-transform: uppercase; letter-spacing: .4px.
      }
      #ccr-sum .ccr-cls-cols { margin-left: auto; display: flex; gap: 9px; flex: none; }
      #ccr-sum .ccr-cls-cols b { width: 16px; text-align: center; font-weight: 700; }
      #ccr-sum .ccr-classes {
        display: grid; grid-auto-flow: column;
        grid-template-rows: repeat(6, auto); grid-template-columns: 1fr 1fr;
        gap: 1px 14px.
      }
      #ccr-sum .ccr-cls {
        display: flex; align-items: center; gap: 5px.
        padding: 2.5px 0; font-size: 10.5px; min-width: 0.
        border-bottom: 1px solid #ffffff08.
      }
      #ccr-sum .ccr-cls i {
        display: grid; place-items: center; min-width: 16px; height: 13px; padding: 0 2px; flex: none.
        border-radius: 4px; color: #fff; font-style: normal.
        font-size: 7.5px; font-weight: 900; letter-spacing: -.04em.
      }
      #ccr-sum .ccr-cls span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #ccr-sum .ccr-n {
        margin-left: auto; flex: none; display: flex; gap: 9px.
      }
      #ccr-sum .ccr-n b {
        width: 16px; text-align: center; font-weight: 700.
        font-variant-numeric: tabular-nums; color: #8b8884.
      }
      #ccr-sum .ccr-n b.has { color: #e8e6e3; }
      #ccr-sum .ccr-cls.zero { opacity: .4; }

      #ccr-sum .ccr-note { color: #9c9a97; font-size: 10.5px; line-height: 1.45; }

      /* The per-move dots, appended inside chess.com's own .node elements. */
      .node .ccr-mark {
        display: inline-flex; align-items: center; justify-content: center.
        min-width: 13px; height: 13px; padding: 0 1px; margin-left: 4px; border-radius: 999px.
        font-size: 8px; font-weight: 900; line-height: 1; letter-spacing: -.05em; color: #fff.
        vertical-align: middle; flex: none.
        box-shadow: 0 1px 2px rgba(0,0,0,.45);
        pointer-events: none.
      }
    `;
    document.head.appendChild(el);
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
    depth: 14,
    cur: 0,
    showArrow: true,
    error: null,
    pendingPgn: null,
    lastErrorAt: 0,
  };

  const CLASS_ORDER = ['best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'blunder'];

  const LABELS = {
    best:         { label: 'Best',       sym: '★',  color: '#81b64c' },
    excellent:    { label: 'Excellent',  sym: '✓',  color: '#81b64c' },
    good:         { label: 'Good',       sym: '+',  color: '#95b776' },
    book:         { label: 'Book',       sym: 'B',  color: '#d5a47d' },
    inaccuracy:   { label: 'Inaccuracy', sym: '?!', color: '#f7c631' },
    mistake:      { label: 'Mistake',    sym: '?',  color: '#ffa459' },
    blunder:      { label: 'Blunder',    sym: '??', color: '#fa412d' },
  };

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
    const b = p.bottom || {};
    const t = p.top || {};
    const cb = b.color && String(b.color)[0].toLowerCase();
    const ct = t.color && String(t.color)[0].toLowerCase();
    if (cb === color) return b;
    if (ct === color) return t;
    return color === (state.payload.bottomColor === 'b' ? 'b' : 'w') ? b : t;
  }

  const playerName = (color) =>
    playerOf(color).username || playerOf(color).name || (color === 'w' ? 'White' : 'Black');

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

  function ensureSummary() {
    let el = document.getElementById('ccr-sum');
    if (el && el.isConnected) return el;

    const sb = sidebar();
    const list = listContainer();
    const host = (list && list.parentElement) || sb;
    if (!host) return null;

    style();
    el = document.createElement('div');
    el.id = 'ccr-sum';
    el.innerHTML = `
      <div class="ccr-head">
        <span class="ccr-title">Review</span>
        <span class="ccr-status">waiting…</span>
        <span class="ccr-fold">▾</span>
      </div>
      <div class="ccr-body"></div>`;

    if (list && list.parentElement) list.parentElement.insertBefore(el, list);
    else host.insertBefore(el, host.firstChild);

    return el;
  }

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

    const head = el.querySelector('.ccr-head');
    if (head && !head.dataset.wired) {
      head.dataset.wired = '1';
      head.addEventListener('click', () => el.classList.toggle('collapsed'));
    }

    const status = el.querySelector('.ccr-status');
    if (state.status === 'analyzing') {
      const pct = state.total ? Math.round((state.done / state.total) * 100) : 0;
      setText(status, `analyzing ${pct}%`);
    } else if (state.status === 'done') {
      setText(status, state.marks ? `${state.marks.length} moves` : 'done');
    } else if (state.status === 'error') {
      setText(status, state.error || 'failed');
    } else {
      setText(status, 'waiting…');
    }

    if (!state.marks || !state.labels) return;

    renderBody(el);
    decorate();
    updateEvalBar(el);
  }

  function bodySignature() {
    const p = state.payload || {};
    return [
      p.id || '',
      state.marks.length,
      state.accuracy ? Math.round(state.accuracy.w * 10) + ':' + Math.round(state.accuracy.b * 10) : '',
    ].join('|');
  }

  function renderBody(el) {
    const body = el.querySelector('.ccr-body');
    if (!body) return;

    const sig = bodySignature();
    if (body.dataset.sig !== sig) {
      body.dataset.sig = sig;
      body.innerHTML = `
        ${resultHtml()}
        <div class="ccr-evalwrap">
          <div class="ccr-evalbar">
            <div class="ccr-evalfill"></div>
            <span class="ccr-evaltxt"><b>0.0</b></span>
          </div>
        </div>
        ${cardsHtml()}
        ${classesHtml()}
        ${footHtml()}`;
    }
  }

  function resultHtml() {
    const raw = rawResult();
    const winner = raw === '1-0' ? playerName('w') : raw === '0-1' ? playerName('b') : null;
    const res = resultText();
    const score = rawResult() === '*' ? '' : rawResult();
    return `<div class="ccr-result">
      <div class="ccr-winner">${esc(winner ? winner + ' won' : res || 'Game review')}</div>
      <div class="ccr-sub">${esc(score)}</div>
    </div>`;
  }

  function cardsHtml() {
    const card = (color) => {
      const acc = accuracyOf(color);
      const rating = playerRating(color);
      const est = estRating(acc);
      const best = countsFor(color).best || 0;
      const pct = acc == null ? 0 : Math.max(0, Math.min(100, acc));
      return `<div class="ccr-card">
        <div class="ccr-ring" style="--pct:${pct.toFixed(1)};--col:${ringColor(acc)}">
          <span>${acc == null ? '–' : acc.toFixed(1)}</span>
        </div>
        <div class="ccr-meta">
          <div class="ccr-who"><span>${esc(playerName(color))}</span>${
            rating != null ? `<em>${rating}</em>` : ''
          }</div>
          <div class="ccr-stats" title="Game rating is estimated from accuracy">
            <div><span>Game rating</span><b>${est == null ? '–' : est}</b></div>
            <div><span>Best moves</span><b>${best}</b></div>
          </div>
        </div>
      </div>`;
    };
    return `<div class="ccr-cards">${card('w')}${card('b')}</div>`;
  }

  function classesHtml() {
    const cw = countsFor('w');
    const cb = countsFor('b');
    const rows = CLASS_ORDER.map((k) => {
      const c = state.labels[k];
      if (!c) return '';
      const nw = cw[k] || 0;
      const nb = cb[k] || 0;
      const zero = !nw && !nb;
      return `<div class="ccr-cls${zero ? ' zero' : ''}" title="${esc(c.label)}">
        <i style="background:${c.color}">${c.sym}</i>
        <span>${esc(c.label)}</span>
        <span class="ccr-n"><b class="${nw ? 'has' : ''}">${nw}</b><b class="${nb ? 'has' : ''}">${nb}</b></span>
      </div>`;
    }).join('');
    return `<div class="ccr-cls-head"><span>Move quality</span><span class="ccr-cls-cols" title="White / Black"><b>W</b><b>B</b></span></div>
      <div class="ccr-classes">${rows}</div>`;
  }

  function footHtml() {
    const depth = state.depth || 14;
    const n = state.marks ? state.marks.length : 0;
    return `<div class="ccr-foot">${n} plies · depth ${depth}<span class="ccr-foot-right">Stockfish 17 lite · local</span></div>`;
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
      if (dot.dataset.cls === mark.cls) return;
      dot.dataset.cls = mark.cls;
      dot.style.background = label.color;
      dot.style.fontSize = label.sym.length > 1 ? '7px' : '9px';
      dot.textContent = label.sym;
      const lost = Number.isFinite(mark.cpLoss) ? Math.round(mark.cpLoss) : 0;
      dot.title = `${label.label} — ${lost} cp worse`;
    });
  }

  function updateEvalBar(el, ply = state.cur) {
    const ev = (state.evals && state.evals[ply]) || { win: 50, text: '0.0' };
    const fill = el.querySelector('.ccr-evalfill');
    const txt = el.querySelector('.ccr-evaltxt b');
    const width = Math.max(0, Math.min(100, ev.win)) + '%';
    if (fill && fill.style.width !== width) fill.style.width = width;
    setText(txt, ev.text || '0.0');
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ------------------------------------------------------------- analysis --- */

  async function start(payload) {
    state.payload = payload;
    state.status = 'waiting';
    state.marks = null;
    state.labels = null;
    state.evals = null;
    state.accuracy = null;
    state.done = 0;
    state.total = 0;
    state.error = null;
    paint();

    if (!alive()) return;
    state.pendingPgn = payload.pgn;
    try {
      chrome.runtime.sendMessage({ type: 'analyze', pgn: payload.pgn, depth: state.depth }).catch(() => {});
    } catch (_) { /* extension reloaded */ }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;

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
      state.cur = msg.marks.length;
      paint();

      console.table(msg.marks.map((m, i) => ({
        ply: i + 1,
        cls: m.cls,
        cpLoss: m.cpLoss,
        acc: m.acc,
        san: m.san,
      })));
    } else if (msg.type === 'analysis-error') {
      state.status = 'error';
      state.error = msg.message;
      state.lastErrorAt = Date.now();
      paint();
    } else if (msg.type === 'focus-panel') {
      const el = document.getElementById('ccr-sum');
      if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  });

  /* -------------------------------------------------------------- monitor --- */

  let busy = false;
  let nullTicks = 0;

  function resetState() {
    state.status = 'idle';
    state.marks = null;
    state.labels = null;
    state.evals = null;
    state.accuracy = null;
    state.cur = 0;
    state.error = null;
    state.pendingPgn = null;
  }

  function clearReview() {
    resetState();
    const el = document.getElementById('ccr-sum');
    if (el) el.remove();
    document.querySelectorAll('.ccr-mark').forEach((d) => d.remove());
  }

  async function tick() {
    if (!alive()) { clearInterval(timer); return; }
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
        if (state.key && ++nullTicks >= 2) { state.key = null; nullTicks = 0; clearReview(); }
        return;
      }
      nullTicks = 0;

      const cur = gameId();
      const key = cur ? 'id:' + cur.id : 'pgn:' + stableId(pgn);

      if (state.key !== key) {
        state.key = key;
        clearReview();
      } else if (state.status === 'done') {
        paint();
        return;
      } else if (state.status === 'error') {
        if (Date.now() - state.lastErrorAt < 20000) return;
        resetState();
      } else if (state.status !== 'idle') {
        return;
      }

      if (!isFinished(pgn)) {
        if (state.marks || state.status !== 'idle') clearReview();
        return;
      }

      const payload = await collect();
      if (!payload.pgn) return;
      if (state.key !== key) return;
      start(payload);
    } finally {
      busy = false;
    }
  }

  let pending = null;
  new MutationObserver(() => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      if (state.marks) paint();
    }, 150);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

  const timer = setInterval(tick, 2500);
  tick();
})();