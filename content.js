// Content script. Injects the review into chess.com's own sidebar, next to the
// move list, instead of opening a tab or floating a panel over the board.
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

      /* The differentiator: how much the clock is costing you. */
      #ccr-sum .ccr-clock {
        display: none; margin-top: 8px; padding: 7px 9px; border-radius: 6px;
        background: #2c2b28; border-left: 2px solid #f5c451;
        color: #cfcdc9; font-size: 10.5px; line-height: 1.45;
      }
      #ccr-sum .ccr-clock.on { display: block; }
      #ccr-sum .ccr-clock b { color: #f5c451; }
      #ccr-sum .ccr-cbars { margin-top: 6px; display: grid; gap: 3px; }
      #ccr-sum .ccr-cb { display: flex; align-items: center; gap: 6px; font-size: 9.5px; }
      #ccr-sum .ccr-cb span { width: 46px; flex: none; color: #9c9a97; }
      #ccr-sum .ccr-cb .track {
        flex: 1; height: 5px; border-radius: 3px; background: #3d3a37; overflow: hidden;
      }
      #ccr-sum .ccr-cb .track i { display: block; height: 100%; border-radius: 3px; }
      #ccr-sum .ccr-cb em {
        width: 30px; flex: none; text-align: right; font-style: normal;
        font-variant-numeric: tabular-nums; color: #cfcdc9;
      }

      #ccr-sum .ccr-foot {
        margin-top: 8px; padding-top: 6px; border-top: 1px solid #3d3a37;
        color: #7d7a76; font-size: 9.5px;
        display: flex; align-items: center; gap: 6px;
      }
      #ccr-sum .ccr-foot span { margin-left: auto; }
      #ccr-sum .ccr-foot-right { display: flex; align-items: center; gap: 8px; }
      #ccr-sum .ccr-arrow-toggle {
        background: #3d3a37; color: #e8e6e3; border: 1px solid #5a564f; border-radius: 999px;
        font: inherit; font-size: 9.5px; padding: 1px 8px; cursor: pointer;
      }
      #ccr-sum .ccr-arrow-toggle:hover { border-color: #f5c451; }
      #ccr-sum .ccr-arrow-toggle.off { opacity: .5; }

      /* Collapse the report when the sidebar needs the room. */
      #ccr-sum.collapsed .ccr-body { display: none; }
      #ccr-sum .ccr-head { cursor: pointer; user-select: none; }
      #ccr-sum .ccr-fold {
        color: #9c9a97; font-size: 9px; line-height: 1;
        transition: transform .15s ease;
      }
      #ccr-sum.collapsed .ccr-fold { transform: rotate(-90deg); }

      /* Eval bar + graph: the scrubber, same idea as chess.com's review. */
      #ccr-sum .ccr-evalwrap { position: relative; }
      #ccr-sum .ccr-evalbar {
        position: relative; height: 14px; border-radius: 3px; overflow: hidden;
        background: #3a3733; border: 1px solid #00000040;
      }
      #ccr-sum .ccr-evalfill {
        position: absolute; left: 0; top: 0; bottom: 0; width: 50%;
        background: #e8e6e3; transition: width .18s ease;
      }
      #ccr-sum .ccr-evaltxt {
        position: absolute; inset: 0; display: grid; place-items: center;
        font-size: 9.5px; font-weight: 800; line-height: 1;
        font-variant-numeric: tabular-nums; pointer-events: none;
      }
      #ccr-sum .ccr-evaltxt b {
        padding: 1px 5px; border-radius: 3px; color: #f2f0ed;
        background: #14130fd0; box-shadow: 0 0 0 1px #00000040;
      }
      #ccr-sum .ccr-graph {
        display: block; width: 100%; height: 52px; margin-top: 5px;
        border-radius: 4px; background: #1c1b19; cursor: pointer; touch-action: none;
      }
      #ccr-sum .ccr-tip {
        position: absolute; top: -2px; transform: translate(-50%, -100%);
        padding: 2px 6px; border-radius: 4px; background: #14130f;
        border: 1px solid #3d3a37; color: #e8e6e3; font-size: 10px;
        white-space: nowrap; opacity: 0; pointer-events: none;
        transition: opacity .1s; z-index: 5;
      }
      #ccr-sum .ccr-tip.on { opacity: 1; }

      /* Current-move inspector: what was played on the position shown, how
         much it cost, how long it took, and what the engine wanted instead. */
      #ccr-sum .ccr-inspect {
        margin-top: 6px; padding: 6px 8px; min-height: 34px;
        border: 1px solid #3d3a37; border-radius: 5px; background: #2b2926;
      }
      #ccr-sum .ccr-inspect-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
      #ccr-sum .ccr-inspect-move { font-weight: 800; font-size: 11px; color: #f2f0ed; white-space: nowrap; }
      #ccr-sum .ccr-inspect-cls {
        display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; flex: none;
        border-radius: 999px; color: #fff; font-size: 9px; font-weight: 800; white-space: nowrap;
      }
      #ccr-sum .ccr-inspect-meta {
        margin-left: auto; color: #cfcdc9; font-size: 9.5px; text-align: right;
        font-variant-numeric: tabular-nums; white-space: nowrap;
      }
      #ccr-sum .ccr-inspect-sub {
        margin-top: 3px; color: #9c9a97; font-size: 10px; line-height: 1.35;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }

      /* Classification table: two compact columns (good moves left, the
         rest right), White/Black count columns aligned under the W/B head. */
      #ccr-sum .ccr-cls-head {
        display: flex; align-items: baseline; gap: 8px; margin: 10px 0 4px;
        padding-bottom: 3px; border-bottom: 1px solid #3d3a37;
        color: #9c9a97; font-size: 9.5px; text-transform: uppercase; letter-spacing: .4px;
      }
      #ccr-sum .ccr-cls-cols { margin-left: auto; display: flex; gap: 9px; flex: none; }
      #ccr-sum .ccr-cls-cols b { width: 16px; text-align: center; font-weight: 700; }
      #ccr-sum .ccr-classes {
        display: grid; grid-auto-flow: column;
        grid-template-rows: repeat(6, auto); grid-template-columns: 1fr 1fr;
        gap: 1px 14px;
      }
      #ccr-sum .ccr-cls {
        display: flex; align-items: center; gap: 5px;
        padding: 2.5px 0; font-size: 10.5px; min-width: 0;
        border-bottom: 1px solid #ffffff08;
      }
      #ccr-sum .ccr-cls i {
        display: grid; place-items: center; min-width: 16px; height: 13px; padding: 0 2px; flex: none;
        border-radius: 4px; color: #fff; font-style: normal;
        font-size: 7.5px; font-weight: 900; letter-spacing: -.04em;
      }
      #ccr-sum .ccr-cls span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #ccr-sum .ccr-n {
        margin-left: auto; flex: none; display: flex; gap: 9px;
      }
      #ccr-sum .ccr-n b {
        width: 16px; text-align: center; font-weight: 700;
        font-variant-numeric: tabular-nums; color: #8b8884;
      }
      #ccr-sum .ccr-n b.has { color: #e8e6e3; }
      #ccr-sum .ccr-cls.zero { opacity: .4; }

      #ccr-sum .ccr-note { color: #9c9a97; font-size: 10.5px; line-height: 1.45; }

      /* The per-move dots, appended inside chess.com's own .node elements. */
      .node .ccr-mark {
        display: inline-flex; align-items: center; justify-content: center;
        min-width: 13px; height: 13px; padding: 0 1px; margin-left: 4px; border-radius: 999px;
        font-size: 8px; font-weight: 900; line-height: 1; letter-spacing: -.05em; color: #fff;
        vertical-align: middle; flex: none;
        box-shadow: 0 1px 2px rgba(0,0,0,.45);
        pointer-events: none;
      }
      .node.ccr-cur { outline: 1px solid #f5c451; outline-offset: -1px; border-radius: 4px; }

      /* The classification badge drawn on the board itself, the way chess.com's
         own review does it: a coloured circle in the corner of the square the
         move landed on. The layer lives on <body> with position:fixed and is
         sized/positioned from the board's real rect in JS — chess.com's board
         component re-renders (and may shadow-DOM) its children, so anything
         appended inside it gets wiped or never paints. */
      #ccr-board-layer {
        position: fixed; left: 0; top: 0; z-index: 99999;
        pointer-events: none; overflow: visible;
      }
      #ccr-board-layer .ccr-badge {
        position: absolute;
        display: flex; align-items: center; justify-content: center;
        transform: translate(-50%, -50%);
        border-radius: 50%;
        background: var(--ccr-c, #81b64c);
        color: #fff; font-weight: 900; line-height: 1; letter-spacing: -.04em;
        font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
        box-shadow: 0 1px 3px rgba(0,0,0,.55), 0 0 0 1.5px rgba(0,0,0,.28);
        transition: background-color .15s linear;
      }
      #ccr-board-layer .ccr-badge.off { display: none; }
      /* Best-move arrow, drawn chess.com-style: thick translucent shaft with
         a triangular head, in SVG so it scales with the board. */
      #ccr-board-layer .ccr-best-arrow {
        position: absolute; inset: 0; width: 100%; height: 100%;
        overflow: visible; pointer-events: none;
      }
      #ccr-board-layer .ccr-best-arrow .shaft {
        stroke: rgba(129,182,76,.72); stroke-linecap: round;
      }
      #ccr-board-layer .ccr-best-arrow .head { fill: rgba(129,182,76,.88); }
      /* Second engine line: amber and thinner, underneath the top move. */
      #ccr-board-layer .ccr-best-arrow.second .shaft { stroke: rgba(245,164,65,.62); }
      #ccr-board-layer .ccr-best-arrow.second .head { fill: rgba(245,164,65,.82); }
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
    depth: 17,
    cur: 0,              // ply being shown in the panel (0 = start)
    showArrow: true,     // draw the top engine-move arrows on the board
    error: null,
    pendingPgn: null,    // PGN of the analysis currently in flight
    lastErrorAt: 0,
  };

  const CLASS_ORDER = [
    'brilliant', 'great', 'forced', 'best', 'excellent', 'good',
    'book', 'inaccuracy', 'mistake', 'miss', 'blunder',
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

    // Put it directly above the move list so it reads as part of the panel.
    if (list && list.parentElement) list.parentElement.insertBefore(el, list);
    else host.insertBefore(el, host.firstChild);

    // Best-arrow toggle lives in the footer, which is rebuilt on sig change;
    // delegate so the listener survives rebuilds.
    el.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('.ccr-arrow-toggle');
      if (!b) return;
      state.showArrow = !state.showArrow;
      b.classList.toggle('off', !state.showArrow);
      paintBoardIcon();
    });

    return el;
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
    syncCur(el);
    drawGraph(el);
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
        ${resultHtml()}
        <div class="ccr-evalwrap">
          <div class="ccr-evalbar">
            <div class="ccr-evalfill"></div>
            <span class="ccr-evaltxt"><b>0.0</b></span>
          </div>
          <canvas class="ccr-graph" width="300" height="52"></canvas>
          <div class="ccr-tip"></div>
        </div>
        <div class="ccr-inspect" aria-live="polite"></div>
        ${cardsHtml()}
        ${clockHtml()}
        ${classesHtml()}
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

  function cardsHtml() {
    const card = (color) => {
      const acc = accuracyOf(color);
      const rating = playerRating(color);
      const est = estRating(acc);
      const loss = avgLossOf(color);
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
          <div class="ccr-stats" title="Game rating is estimated from accuracy · loss is the average win chance given up per move">
            <div><span>Game rating</span><b>${est == null ? '–' : est}</b></div>
            <div><span>Loss / move</span><b>${loss == null ? '–' : loss.toFixed(1) + '%'} · best ${best}</b></div>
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
    const depth = state.depth || 17;
    const n = state.marks ? state.marks.length : 0;
    return `<div class="ccr-foot">${n} plies · depth ${depth}<span class="ccr-foot-right"><button type="button" class="ccr-arrow-toggle${state.showArrow ? '' : ' off'}" title="Show the engine's top 2 moves as arrows on the board">Best arrows</button>Stockfish 17 lite · local</span></div>`;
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
    if (!cv || !evals || !evals.length) return;

    const w = cv.clientWidth || 300;
    const h = 52;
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

    ctx.fillStyle = '#151412';
    ctx.fillRect(0, 0, w, h);

    ctx.beginPath();
    ctx.moveTo(0, h);
    evals.forEach((e, i) => ctx.lineTo(x(i), y(e ? e.win : 50)));
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = 'rgba(232,230,227,.75)';
    ctx.fill();

    ctx.beginPath();
    evals.forEach((e, i) => {
      const px = x(i);
      const py = y(e ? e.win : 50);
      i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
    });
    ctx.strokeStyle = '#f5c451';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Dots on the moves worth looking at.
    const DOTS = ['brilliant', 'great', 'inaccuracy', 'mistake', 'miss', 'blunder'];
    const step = w / Math.max(1, n);
    if (step >= 4) {
      (state.marks || []).forEach((m, i) => {
        if (!DOTS.includes(m.cls)) return;
        const e = evals[i + 1];
        if (!e) return;
        const label = state.labels && state.labels[m.cls];
        ctx.beginPath();
        ctx.arc(x(i + 1), y(e.win), 2.2, 0, Math.PI * 2);
        ctx.fillStyle = label ? label.color : '#f5c451';
        ctx.fill();
      });
    }

    // Playhead.
    const px = x(Math.min(state.cur, n));
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.strokeStyle = 'rgba(245,196,81,.95)';
    ctx.lineWidth = 1;
    ctx.stroke();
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
      tip.textContent = `${plyLabel(ply)} · ${ev ? ev.text : '–'}`;
      const r = cv.getBoundingClientRect();
      const left = Math.max(34, Math.min((r.width || 300) - 34, e.clientX - r.left));
      tip.style.left = left + 'px';
      tip.classList.add('on');
      updateEvalBar(el, ply);
    };

    const seek = (ply) => {
      state.cur = Math.max(0, Math.min(state.marks ? state.marks.length : 0, ply));
      drawGraph(el);
      updateEvalBar(el);
      updateInspector(el);
      markCur(el);
      goToBoard(state.cur);
    };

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
      const el = document.getElementById('ccr-sum');
      if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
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
    const el = document.getElementById('ccr-sum');
    if (el) el.remove();
    document.querySelectorAll('.ccr-mark').forEach((d) => d.remove());
    document.querySelectorAll('.ccr-cur').forEach((n) => n.classList.remove('ccr-cur'));
    removeBoardLayer();
  }

  // Works on game pages and on /analysis (where there is no game id in the URL,
  // so the PGN itself is the identity).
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

      if (!isFinished(pgn)) {
        // Live or unfinished game: nothing to review, show nothing.
        if (state.marks || state.status !== 'idle') clearReview();
        return;
      }

      const payload = await collect();
      if (!payload.pgn) return;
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
      if (state.marks) paint();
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
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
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
