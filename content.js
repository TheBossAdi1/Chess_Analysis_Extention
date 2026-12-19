// Finished-game review in a dedicated AdiNalysis sidebar tab.
//
// Division of labour:
//   content script  → finds the game, injects the UI, colours the moves
//   offscreen doc   → runs Stockfish (page CSP forbids wasm-eval here)
//   background      → relays messages between the two
(() => {
  const TAG = 'adinalysis';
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
        if (e.source !== window || e.data?.source !== TAG + '-page' || e.data.type !== 'pgn') return;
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

  // Storage module helper (loaded lazily from web_accessible_resources).
  let storageModule = null;
  let storagePromise = null;
  function loadStorage() {
    if (storageModule) return Promise.resolve(storageModule);
    if (!alive()) return Promise.resolve(null);
    if (!storagePromise) {
      storagePromise = import(chrome.runtime.getURL('storage.js'))
        .then((m) => { storageModule = m; return m; })
        .catch((err) => {
          console.warn('[AdiNalysis] storage module unavailable', err);
          storagePromise = null;
          return null;
        });
    }
    return storagePromise;
  }

  function hashPgn(s) {
    let h = 5381;
    const text = String(s || '');
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
    return 'pgn_' + h.toString(36);
  }

  // On /analysis there is no game id in the URL, so derive a stable one from
  // the played mainline so variations never orphan the cached report.
  function stableId(pgn) {
    if (storageModule) return storageModule.stableId(pgn);
    return hashPgn(pgn);
  }

  // Pre-v0.11.2 /analysis cache key (raw PGN hash) for backward compatibility.
  function legacyStableId(pgn) {
    if (storageModule) return storageModule.legacyStableId(pgn);
    return hashPgn(pgn);
  }

  async function collect(cur, fromBoard) {
    const out = {
      id: cur ? cur.id : 'local_' + Date.now(),
      url: location.href,
      pgn: null,
      moveTimestamps: null,
      bottomColor: null,
      players: null,
      reviewer: fromBoard?.username || null,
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

    if (fromBoard) {
      if (!out.pgn && fromBoard.pgn) out.pgn = fromBoard.pgn;
      if (!out.bottomColor) out.bottomColor = fromBoard.flipped ? 'b' : 'w';
    }

    if (!out.pgn) {
      const sans = scrapeMoves();
      if (sans.length) out.pgn = toPgn(sans);
    }
    if (!out.moveTimestamps) out.moveTimestamps = scrapeTimes();
    if (!cur && out.pgn) {
      out.id = stableId(out.pgn);
      out.legacyId = legacyStableId(out.pgn);
    }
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
    if (!open) training?.close();
    // Closing the panel stops the playback automatically (the board stays
    // where it is; Chess.com's move list still navigates from there).
    if (!open && (playback || playbackIntent)) exitPlayback('silent');
    if (!tabs) return;
    applySelection();
    if (open) paint();
  }

  function unmountTab() {
    if (!tabs) return;
    exitPlayback('silent');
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
    button.innerHTML = `${chartIcon}<span>AdiNalysis</span>`;
    const panel = document.createElement('section');
    panel.id = 'ccr-sum';
    panel.setAttribute('dir', 'ltr');
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', 'ccr-tab');
    panel.tabIndex = 0;
    panel.innerHTML = '<div class="ccr-status" role="status"></div><div class="ccr-retry-entry" hidden></div>' +
      '<div class="ccr-body"></div><section class="ccr-training" dir="ltr" hidden></section>';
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
      const retry = e.target.closest('[data-open-retry]');
      if (retry) {
        openRetry(retry.dataset.openRetry === 'move');
        return;
      }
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
      // Continuation actions and playback controls (v0.11.1).
      const act = e.target.closest('.ccr-act');
      if (act) {
        e.preventDefault();
        startContinuation(act.dataset.kind);
        return;
      }
      const tok = e.target.closest('.ccr-tok');
      if (tok && playback) {
        transport(async () => {
          const target = Number(tok.dataset.tok) + 1;
          const index = Number(tok.dataset.pv);
          if (index !== playback.lineIdx && !await switchLine(index, false)) return;
          await playTo(target);
        });
        return;
      }
      const ctrl = e.target.closest('[data-ctrl]');
      if (ctrl && playback) {
        const k = ctrl.dataset.ctrl;
        if (k === 'pause' || k === 'play') { togglePlay(); return; }
        if (playback.locked || playback.busy) return;
        if (k === 'prev') transport(() => playTo(playback.step - 1));
        else if (k === 'next') transport(() => playTo(playback.step + 1));
        else if (k === 'end') transport(() => playTo(playback.nodes.length));
        else if (k === 'restart') transport(restartLine);
        else if (k === 'return') transport(returnToOrigin);
        else if (k === 'extend') extendLine();
        else if (k === 'more') moreLines();
        return;
      }
      const speed = e.target.closest('[data-speed]');
      if (speed && playback) {
        playback.speed = Number(speed.dataset.speed) || 1;
        if (!playback.paused && playback.stage === 'play' && !playback.busy && !playback.locked)
          scheduleStep(800 / playback.speed);
        paint();
        return;
      }
      const lineRow = e.target.closest('.ccr-line-row');
      if (lineRow && playback) {
        const index = Number(lineRow.dataset.line);
        transport(() => index === playback.lineIdx ? restartLine() : switchLine(index));
        return;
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

  // Keep the transport and SAN buttons mounted across plies, so a timer
  // tick doesn't steal focus or replace a button between pointer-down/up.
  const playbackMarkup = new WeakMap();
  const inspectorInputs = new WeakMap();
  const graphInputs = new WeakMap();
  function unchanged(inputs, element, next) {
    const prior = inputs.get(element);
    if (prior?.length === next.length && prior.every((value, i) => value === next[i])) return true;
    inputs.set(element, next);
    return false;
  }
  function paintPlayback(box, html) {
    if (playbackMarkup.get(box) === html && box.firstElementChild?.matches('.ccr-play')) return;
    const template = document.createElement('template');
    template.innerHTML = html;
    function sync(parent, source) {
      for (const [i, next] of [...source.childNodes].entries()) {
        const old = parent.childNodes[i];
        if (!old) parent.append(next.cloneNode(true));
        else if (old.nodeName !== next.nodeName) old.replaceWith(next.cloneNode(true));
        else if (old.nodeType === Node.TEXT_NODE) {
          if (old.data !== next.data) old.data = next.data;
        } else {
          for (const { name } of [...old.attributes])
            if (!next.hasAttribute(name) && !(name === 'open' && old.tagName === 'DETAILS'))
              old.removeAttribute(name);
          for (const { name, value } of next.attributes)
            if (old.getAttribute(name) !== value) old.setAttribute(name, value);
          sync(old, next);
        }
      }
      while (parent.childNodes.length > source.childNodes.length) parent.lastChild.remove();
    }
    sync(box, template.content);
    playbackMarkup.set(box, html);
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

  // Read-only debug snapshot for the browser test harness, written as a data
  // attribute (DOM is shared between worlds; message roundtrips are not).
  function paintDebug(el) {
    const stats = JSON.stringify({
      nodes: tree ? tree.nodes.length : null,
      lines: playback?.lines.length ?? null,
    });
    if (el.dataset.ccrDebug !== stats) el.dataset.ccrDebug = stats;
  }

  function paint() {
    const el = ensureSummary();
    if (!el) return;

    const status = el.querySelector('.ccr-status');
    const trainingOn = !!training?.active();
    el.querySelector('.ccr-body').hidden = trainingOn;
    document.documentElement.toggleAttribute('data-ccr-training', trainingOn);
    training?.mount(el.querySelector('.ccr-training'));
    const entry = el.querySelector('.ccr-retry-entry');
    entry.hidden = trainingOn || !trainingParts?.reviewRoute(location.pathname) || !reviewOpen ||
      (!state.marks && !savedRetry);
    setHtml(entry, entry.hidden ? '' : '<button type="button" class="ccr-act" data-open-retry="game">Retry mistakes</button>');
    if (trainingOn) { status.hidden = true; return; }
    status.hidden = state.status === 'done';
    if (!state.marks || !state.labels) {
      paintDebug(el);
      const pct = state.total ? Math.round(100 * state.done / state.total) : 0;
      status.toggleAttribute('data-progress', state.status === 'analyzing');
      status.style.setProperty('--done', `${pct}%`);
      setText(status, state.status === 'error' ? state.error || 'Analysis failed' :
        state.status === 'analyzing' ? `Analyzing game… ${pct}%` : 'Preparing game review…');
      return;
    }
    renderBody(el);
    // Query the move list once per paint pass instead of three times.
    const nodes = moveNodes();
    decorate(nodes);
    syncCur(el, nodes);
    if (reviewOpen) drawGraph(el);
    updateEvalBar(el);
    updateInspector(el);
    markCur(el, nodes);
    paintDebug(el);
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

  // Use the same scalable artwork on the board, in the move list and in the
  // report. In particular, !! and ?? should not depend on the OS emoji font.
  const bang = 'M9 2H15L14.2 15H9.8ZM9.1 17H14.9V22H9.1Z';
  const question = 'M4.6 7.8C5 3.8 7.8 1.5 12.4 1.5C17 1.5 19.6 3.8 19.6 7.2C19.6 12 14.5 12 14.5 15H9.2C9.2 10 14 10 14 7.4C14 5.3 10.1 5 10 8.3ZM9 17H14.8V22H9Z';
  const glyphs = {
    great: bang,
    mistake: question,
    forced: 'M6 2H20V7H12V10H19V15H12V22H6Z',
    best: 'M12 1 15 8.3 23 9 17 14.3 18.8 22 12 17.8 5.2 22 7 14.3 1 9 9 8.3Z',
    book: 'M1 4Q6 2 11.3 5V21Q6 18 1 19ZM23 4Q18 2 12.7 5V21Q18 18 23 19Z',
    excellent: 'M2 10H6V21H2ZM7 10Q12 6 12 2C16 1 16 5 15 9H20Q23 9 22 12L20 19Q20 21 17 21H11L7 20Z',
    good: 'M1 12 5 8 10 13 19 3 23 7 10 21Z',
    miss: 'M3 7 7 3 12 8 17 3 21 7 16 12 21 17 17 21 12 16 7 21 3 17 8 12Z',
  };
  const pairs = { brilliant: [bang, bang], inaccuracy: [question, bang], blunder: [question, question] };

  function moveGlyph(key) {
    const pair = pairs[key];
    let paths;
    if (pair) {
      const gap = key === 'brilliant' ? 4.2 : 5.4;
      const scale = key === 'brilliant' ? 1 : .72;
      paths = pair.map((d, i) => {
        const x = 12 + (i ? gap : -gap);
        return `<path transform="translate(${x} 0) scale(${scale} 1) translate(-12 0)" d="${d}"/>`;
      }).join('');
    } else {
      paths = `<path d="${glyphs[key]}"/>`;
    }
    return `<svg class="ccr-glyph" viewBox="0 0 24 24" fill="white" aria-hidden="true">${paths}</svg>`;
  }

  function classIcon(key, title = '') {
    const label = state.labels[key];
    if (!label) return '<span class="ccr-empty" title="No moves in this group">–</span>';
    return `<span class="ccr-icon" style="background:${label.color}" title="${esc(title || label.label)}">${moveGlyph(key)}</span>`;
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

  function originalIndex(node, order) {
    if (node.closest('.variation, .variation-line, [data-variation], [class*="variation-"]')) return -1;
    const index = plyIndex(node, order);
    return state.marks[index]?.san === nodeSan(node) ? index : -1;
  }

  function decorate(nodes = moveNodes()) {
    if (!state.marks || !state.labels) return;
    if (!nodes.length) return;

    nodes.forEach((node, order) => {
      const saved = variationNodes.get(node);
      const index = originalIndex(node, order);
      const mark = index >= 0 ? state.marks[index] : saved?.san === nodeSan(node) ? saved.mark : null;
      if (!mark) {
        node.querySelector(':scope > .ccr-mark')?.remove();
        return;
      }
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
      dot.innerHTML = moveGlyph(mark.cls);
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
    }
    if (layer.querySelectorAll('.ccr-best-arrow path.shaft').length !== 2 || !layer.querySelector('.ccr-badge')) {
      // One SVG unit is one square. The browser handles board resizing and
      // high-DPI displays without rounding individual vertices to pixels.
      const arrow = (rank) => `<svg class="ccr-best-arrow ${rank}" viewBox="0 0 8 8"
        preserveAspectRatio="none" aria-hidden="true" style="display:none">
        <path class="shaft" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/>
        <path class="head" fill="currentColor"/></svg>`;
      layer.innerHTML = arrow('second') + arrow('first') + '<div class="ccr-badge off"></div>';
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

  function paintBestArrow(svg, uci, flipped, scale = 1) {
    if (!uci || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci) || uci.slice(0, 2) === uci.slice(2, 4)) {
      svg.style.display = 'none';
      return;
    }
    svg.style.display = 'block';
    const key = `${uci}:${flipped}`;
    if (svg.dataset.move === key) return;
    svg.dataset.move = key;
    const from = squareXY(uci.slice(0, 2), flipped);
    const to = squareXY(uci.slice(2, 4), flipped);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    let shaft = `M${from.x + .5} ${from.y + .5}`;
    let last = from;
    // Knights travel the long leg first, then turn into the target square.
    if (Math.abs(dx * dy) === 2) {
      last = Math.abs(dx) === 2 ? { x: to.x, y: from.y } : { x: from.x, y: to.y };
      shaft += `L${last.x + .5} ${last.y + .5}`;
    }
    const angle = Math.atan2(to.y - last.y, to.x - last.x);
    const length = .5 * scale;
    const half = .31 * scale;
    const tipX = to.x + .5;
    const tipY = to.y + .5;
    const baseX = tipX - length * Math.cos(angle);
    const baseY = tipY - length * Math.sin(angle);
    const line = svg.querySelector('.shaft');
    line.setAttribute('stroke-width', .24 * scale);
    line.setAttribute('d', `${shaft}L${baseX} ${baseY}`);
    const head = svg.querySelector('.head');
    head.setAttribute('d', `M0 0L${-length} ${half}V${-half}Z`);
    head.setAttribute('transform', `translate(${tipX} ${tipY}) rotate(${angle * 180 / Math.PI})`);
  }

  // Draw the badge for the move the panel is currently sitting on, plus the
  // best-move arrow for the position shown. Called from markCur(), which
  // already runs on every seek, click and repaint, and from
  // resize/scroll/board-resize handlers so the fixed overlay tracks the board.
  function paintBoardIcon() {
    if (!state.marks) return;
    if (training?.active()) return;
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

    const mark = cursorMark();
    const label = mark && state.labels && state.labels[mark.cls];
    const hasBadge = !!(mark && label && mark.to);
    const ev = cursorEval();
    const activeLineMove = !checking && playback &&
      tree?.current === (playback.step ? playback.nodes[playback.step - 1] : playback.origin)
      ? playback.nodes[playback.step]?.uci : null;
    const best = state.showArrow ? (activeLineMove || ev?.best || null) : null;
    const best2 = !activeLineMove && best && ev?.best2 && ev.best2.slice(0, 4) !== best.slice(0, 4) ? ev.best2 : null;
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

    const flipped = boardFlipped(board);
    paintBestArrow(layer.querySelector('.ccr-best-arrow.second'), best2, flipped, .8);
    paintBestArrow(layer.querySelector('.ccr-best-arrow.first'), best, flipped);

    if (!hasBadge) {
      if (!badge.classList.contains('off')) badge.classList.add('off');
      return;
    }
    const { x, y } = squareXY(mark.to, flipped);
    const sqW = r.width / 8;
    const sqH = r.height / 8;
    // Sit across the corner, clear of the piece, except at the board edges.
    const size = Math.max(14, Math.round(Math.min(sqW, sqH) * .42));
    const inset = size / 2 + 2;
    badge.style.left = `${Math.min((x + .95) * sqW, r.width - inset)}px`;
    badge.style.top = `${Math.max((y + .05) * sqH, inset)}px`;
    badge.style.width = badge.style.height = `${size}px`;
    if (badge.dataset.cls !== mark.cls) {
      badge.dataset.cls = mark.cls;
      badge.style.backgroundColor = label.color;
      badge.innerHTML = moveGlyph(mark.cls);
    }
    badge.title = `${label.label} — ${Number.isFinite(mark.loss) ? mark.loss.toFixed(1) : '0.0'}% win chance lost`;
    if (badge.classList.contains('off')) badge.classList.remove('off');
  }

  /* ------------------------------------------------------- eval + graph --- */

  function updateEvalBar(el, ply) {
    // The rank score belongs to the fork, not to the current position.
    const ev = playback || ply == null || branch || checking ? cursorEval() : state.evals?.[ply];
    const bar = el.querySelector('.ccr-evalbar');
    if (bar) bar.hidden = !ev;
    const fill = el.querySelector('.ccr-evalfill');
    const txt = el.querySelector('.ccr-evaltxt b');
    const width = ev ? Math.max(0, Math.min(100, ev.win)) + '%' : '0%';
    if (fill && fill.style.width !== width) fill.style.width = width;
    setText(txt, ev?.text || '');
  }

  function plyLabel(ply) {
    if (!ply) return 'Start';
    const m = state.marks && state.marks[ply - 1];
    return `${Math.floor((ply - 1) / 2) + 1}${ply % 2 ? '.' : '...'} ${m ? m.san : ''}`;
  }

  // Explanations are deterministic functions of the position, move, mark and
  // cached engine packs. Cache by all of those so revisiting a move (or the
  // same position in another game) is instant and never drifts from the UI.
  function explanationForCurrent(ply, move, before, after) {
    if (!explainModule || !tree || !move) return null;
    let fen = null;
    let prevMark = null;
    if (branch) {
      fen = branch.parent && branch.parent.fen;
      prevMark = branch.parent ? branch.parent.mark || null : null;
    } else {
      fen = tree.main && tree.main[ply - 1] && tree.main[ply - 1].fen;
      prevMark = ply >= 2 ? state.marks[ply - 2] : null;
    }
    if (!fen) return null;
    const uci = move.uci || (move.from && move.to
      ? move.from + move.to + (move.promotion || '')
      : '');
    if (!uci) return null;
    const input = { fen, uci, mark: move, before, after, prevMark };
    let key;
    try { key = explainModule.explanationKey(input); } catch (_) { return null; }
    if (explainCache.has(key)) {
      const hit = explainCache.get(key);
      explainCache.delete(key);
      explainCache.set(key, hit);
      return hit;
    }
    let result = null;
    try {
      result = explainModule.explainMove(input);
    } catch (error) {
      console.warn('[AdiNalysis] Explanation unavailable', error);
    }
    explainCache.set(key, result);
    if (explainCache.size > EXPLAIN_CACHE_MAX) {
      explainCache.delete(explainCache.keys().next().value);
    }
    return result;
  }

  const FACT_NAMES = {
    mate: 'forced mate', 'missed-mate': 'missed mate', 'allows-mate': 'allows mate',
    fork: 'fork', 'allows-fork': 'allows fork', pin: 'pin', skewer: 'skewer',
    discovered: 'discovered attack', 'double-check': 'double check',
    'back-rank': 'back-rank weakness', 'back-rank-mate': 'back-rank mate',
    trapped: 'trapped piece', overloaded: 'overloaded defender',
    removal: 'removes a defender', deflection: 'deflection', decoy: 'decoy',
    zwischenzug: 'zwischenzug', sacrifice: 'sacrifice',
    'unsound-sacrifice': 'unsound sacrifice', promotion: 'promotion',
    'promotion-threat': 'promotion threat', passed: 'passed pawn',
    perpetual: 'perpetual check', capture: 'winning capture',
    'pv-win': 'material gain in the engine line', hanging: 'hanging piece',
    stalemate: 'stalemate', 'loses-material': 'losing material',
    castling: 'castling', development: 'development',
    center: 'central control', 'open-file': 'open file', rook: 'rook activity',
    outpost: 'outpost', 'bishop-pair': 'bishop pair', exchange: 'exchange',
    'king-activity': 'endgame king activity', mobility: 'mobility',
    'pawn-structure': 'pawn structure', 'castling-loss': 'castling rights',
    'bishop-pair-loss': 'bishop pair', 'king-shield': 'king safety',
    isolated: 'isolated pawn', doubled: 'doubled pawns', backward: 'backward pawn',
    passivity: 'passivity',
  };

  function explanationHtml(ex, before, after, alternativeAction = '') {
    if (!ex || !ex.text) return '';
    const tags = (Array.isArray(ex.tags) ? ex.tags : []).slice(0, 3);
    const alt = ex.alt;
    const pv = before && Array.isArray(before.pvSans) ? before.pvSans.slice(0, 5) : [];
    const posKeys = [...new Set(ex.facts && ex.facts.positives || [])];
    const negKeys = [...new Set(ex.facts && ex.facts.negatives || [])];
    const posSignals = posKeys.map((k) => FACT_NAMES[k] || k);
    const negSignals = negKeys.map((k) => FACT_NAMES[k] || k);
    const basisText = ex.basis === 'tactical'
      ? 'Basis: concrete tactics from the board and the engine line.'
      : ex.basis === 'positional'
        ? 'Basis: a positional change backed by the engine evaluation.'
        : 'Basis: evaluation change only — no concrete tactic or positional cause was validated.';
    const details = [
      before?.text || after?.text ? `Evaluation ${before?.text || '–'} → ${after?.text || '–'}` : '',
      basisText,
      posSignals.length ? `What the move does: ${posSignals.join(', ')}` : '',
      negSignals.length ? `What goes wrong: ${negSignals.join(', ')}` : '',
      pv.length ? `Engine line: ${pv.join(' ')}` : '',
    ].filter(Boolean);
    return '<div class="ccr-explain">' +
      `<div class="ccr-explain-text">${esc(ex.text)}</div>` +
      (alt ? `<div class="ccr-explain-alt"><b>Better: ${esc(alt.san)}</b> — ${esc(alt.text)}` +
        (alternativeAction ? `<div class="ccr-actions">${alternativeAction}</div>` : '') + '</div>' : '') +
      (tags.length ? `<div class="ccr-explain-tags">${tags.map((t) => `<span class="ccr-explain-tag">${esc(t)}</span>`).join('')}</div>` : '') +
      `<details class="ccr-explain-more"><summary>Why this grade?</summary><div class="ccr-explain-detail">${details.map((l) => `<div>${esc(l)}</div>`).join('')}</div></details>` +
      '</div>';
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

    if (playback) {
      box.hidden = false;
      inspectorInputs.delete(box);
      paintPlayback(box, playbackHtml());
      return;
    }
    if (checking || (branch && !branch.mark)) {
      if (branch) box.hidden = false;
      inspectorInputs.delete(box);
      setText(box, branch ? (branch.error || 'Analyzing variation…') : '');
      return;
    }
    // The normal path always renders content (played move or start position),
    // so the inspector is visible for graph, move-list and board navigation.
    box.hidden = false;
    const ply = branch?.ply ?? state.cur;
    const move = cursorMark();
    const curEv = cursorEval();
    const before = evalBeforeCursor();
    // Skip rebuilding explanation strings and DOM markup when nothing changed.
    const retryEdge = branch || tree?.main[state.cur];
    const canRetry = !!trainingParts && !!retryEdge?.parent && BAD.includes(move?.cls) &&
      !!before?.best && before.best !== retryEdge.uci && Number.isFinite(curEv?.win);
    const inspectSig = [
      state.key, state.marks, state.labels, tree, branch, move, before, curEv,
      ply, tracking, explainModule, contModule, playbackUnavailable, canRetry,
      flashNote, state.times, lineCache.get(`${state.depth}:3:${tree?.current?.fen}`),
    ];
    if (unchanged(inspectorInputs, box, inspectSig)) return;
    const label = move && state.labels && state.labels[move.cls];

    const playedUci = move ? String(move.uci || ((move.from || '') + (move.to || ''))) : '';
    const sameMove = (uci) => !!uci && playedUci === uci;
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
      const t = !branch && state.times && state.times[ply - 1];
      if (Number.isFinite(t)) meta.push(`⏱ ${t < 10 ? t.toFixed(1) : Math.round(t)}s`);
      if (rank) meta.push(`played #${rank}`);
    } else {
      meta.push('to move');
    }

    const title = branch ? `${branch.parent.fen.split(' ')[5]}${move.color === 'w' ? '.' : '...'} ${move.san}`
      : move ? plyLabel(ply) : 'Start position';
    const explanation = move ? explanationForCurrent(ply, move, before, cursorEval()) : null;
    const buttons = continuationButtons();
    const actions = (explanation?.alt ? '' : buttons.best) + buttons.other;
    const full = `${title}${label ? ` — ${label.label}` : ''}${explanation ? ` — ${explanation.text}` : ''}${sub ? ` · ${sub}` : ''}`;
    const html =
      `<div class="ccr-inspect-top" title="${esc(full)}">` +
      `<span class="ccr-inspect-move">${esc(title)}</span>` +
      (label ? `<span class="ccr-inspect-cls" style="background:${esc(label.color)}">${esc(label.sym)} ${esc(label.label)}</span>` : '') +
      `<span class="ccr-inspect-meta">${esc(meta.join(' · '))}</span></div>` +
      explanationHtml(explanation, before, cursorEval(), buttons.best) +
      (sub ? `<div class="ccr-inspect-sub" title="${esc(full)}">${esc(sub)}</div>` : '') +
      (flashNote ? `<div class="ccr-flash">${esc(flashNote.text)}</div>` : '') +
      (actions || canRetry ? `<div class="ccr-actions">${actions}${canRetry ?
        '<button type="button" class="ccr-act" data-open-retry="move">Retry this move</button>' : ''}</div>` : '') + buttons.fallback;
    setHtml(box, html);
  }

  // The continuation panel: line list, clickable SAN notation with move
  // numbers, compact transport controls and speed. Only rendered while a
  // continuation is active, so the inspector stays compact otherwise.
  function playbackHtml() {
    const p = playback;
    const line = p.line;
    const evalText = line.text ||
      (line.mate != null ? `${line.mate > 0 ? '+' : '-'}M${Math.abs(line.mate)}` : '');
    const tokensFor = (moves, index) => contModule.formatTokens(p.origin.fen, moves).map((t) =>
      `<button type="button" class="ccr-tok${index !== p.lineIdx ? '' : t.i === p.step - 1 ? ' cur' : t.i < p.step ? ' done' : ''}"` +
      ` data-pv="${index}" data-tok="${t.i}" title="Show ${esc(t.label)} ${esc(t.san)} on the board">` +
      `${t.white || t.i === 0 ? `<i>${esc(t.label)}</i> ` : ''}${esc(t.san)}</button>`
    ).join('');
    const tokens = tokensFor(line.moves, p.lineIdx);
    const rows = p.lines.map((l, i) => {
      const preview = l.san.slice(0, 4).join(' ') + (l.san.length > 4 ? ' …' : '');
      const ltext = l.text || (l.mate != null ? `${l.mate > 0 ? '+' : '-'}M${Math.abs(l.mate)}` : '');
      return `<button type="button" class="ccr-line-row${i === p.lineIdx ? ' on' : ''}" data-line="${i}"` +
        ` title="Play engine line ${i + 1} (${esc(ltext)})">` +
        `<span class="ccr-line-rank">#${l.rank}</span>` +
        `<span class="ccr-line-eval">${esc(ltext)}</span>` +
        `<span class="ccr-line-san">${esc(preview)}</span>` +
        `<span class="ccr-line-play" aria-hidden="true">▶</span></button>` +
        (i === p.lineIdx ? '' : `<details class="ccr-line-details"><summary>Line #${l.rank} moves</summary>` +
          `<div class="ccr-play-pv">${tokensFor(l.moves, i)}</div></details>`);
    }).join('');
    const canPrev = p.step > 0;
    const canNext = p.step < p.nodes.length;
    const controls = [
      ['restart', '⏮', 'Restart continuation from the original position', true],
      ['prev', '◀', 'Previous move', canPrev],
      [p.paused || p.stage === 'ended' ? 'play' : 'pause', p.paused || p.stage === 'ended' ? '▶' : '⏸',
        p.paused || p.stage === 'ended' ? 'Play' : 'Pause', canNext],
      ['next', '▶', 'Next move', canNext],
      ['end', '⏭', 'Jump to the end of the line', canNext],
      ['return', '↩', 'Return to the original position and exit', true],
    ].map(([k, g, t, on]) =>
      `<button type="button" class="ccr-pbtn" data-ctrl="${k}" title="${t}" aria-label="${t}"${on ? '' : ' disabled'}>${g}</button>`
    ).join('');
    const speeds = [0.5, 1, 2].map((s) =>
      `<button type="button" class="ccr-speed${p.speed === s ? ' on' : ''}" data-speed="${s}"` +
      ` title="Playback speed ${s}×">${s}×</button>`
    ).join('');
    const extra = [
      p.stage === 'ended' && !p.line.terminal && p.step === p.nodes.length
        ? '<button type="button" class="ccr-pbtn wide" data-ctrl="extend" title="Analyse deeper from the final position">Extend line</button>' : '',
      p.lines.length < 3
        ? '<button type="button" class="ccr-pbtn wide" data-ctrl="more" title="Search up to 3 engine lines from the start position">More lines</button>' : '',
    ].filter(Boolean).join('');
    const stage = p.stage === 'failed' ? 'stopped'
      : p.stage === 'restore' ? 'returning…'
      : p.stage === 'ended' ? 'end of line'
      : p.paused ? 'paused' : 'playing';
    const mark = cursorMark();
    const before = evalBeforeCursor();
    const explanation = mark ? explanationForCurrent(branch?.ply ?? state.cur, mark, before, cursorEval()) : null;
    const kind = { best: 'Best line before the move', consequence: 'Consequence after the move', here: 'From this position' }[p.kind];
    return '<div class="ccr-play">' +
      `<div class="ccr-play-head"><span class="ccr-play-title">Engine line ${line.rank}<i>/${p.lines.length}</i></span>` +
      `<span class="ccr-play-eval">${esc(evalText)}</span>` +
      `<span class="ccr-play-state" data-stage="${p.stage}">${stage}</span></div>` +
      `<div class="ccr-play-lines">${rows}</div>` +
      `<div class="ccr-play-pv">${tokens || '<span class="ccr-play-empty">No playable moves in this line.</span>'}</div>` +
      `<div class="ccr-play-ctrl">${controls}<span class="ccr-play-speeds">${speeds}</span></div>` +
      (extra ? `<div class="ccr-play-extra">${extra}</div>` : '') +
      `<div class="ccr-play-note">${esc(p.note || kind)}</div>` +
      explanationHtml(explanation, before, cursorEval()) +
      '</div>';
  }

  function drawGraph(el) {
    const cv = el.querySelector('.ccr-graph');
    const evals = state.evals;
    if (!cv || !evals || !evals.length || el.hidden) return;

    const w = cv.clientWidth || 300;
    const h = cv.clientHeight || 88;
    const dpr = window.devicePixelRatio || 1;
    if (unchanged(graphInputs, cv, [evals, state.marks, state.labels, state.cur,
      !!branch || checking, w, h, dpr])) return;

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
    cv.setAttribute('aria-valuetext', branch || checking ? 'Original game' :
      `${plyLabel(state.cur)} · ${evals[state.cur]?.text || '–'}`);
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
    if (!branch && !checking && state.cur > 0 && state.cur < n) {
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
      if (playback || playbackIntent) exitPlayback('silent');
      el.querySelector('.ccr-inspect').hidden = false;
      const target = Math.max(0, Math.min(state.marks ? state.marks.length : 0, ply));
      if (tracking) {
        goToBoard(target);
        probePosition();
        return;
      }
      state.cur = target;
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

  function markCur(el, nodes = moveNodes()) {
    nodes.forEach((node, order) => {
      const on = !checking && (branch ? variationNodes.get(node) === branch :
        state.cur > 0 && originalIndex(node, order) === state.cur - 1);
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
    if (!state.marks || tracking) return false;
    const next = Math.max(0, Math.min(state.marks.length, ply | 0));
    if (next === state.cur) return false;
    state.cur = next;
    drawGraph(el);
    updateEvalBar(el);
    updateInspector(el);
    markCur(el);
    return true;
  }

  function selectedNode(nodes) {
    const marked = (n) =>
      n.classList.contains('selected') ||
      n.classList.contains('current') ||
      n.classList.contains('active') ||
      n.classList.contains('highlight') ||
      (n.hasAttribute('aria-current') && n.getAttribute('aria-current') !== 'false') ||
      n.getAttribute('aria-selected') === 'true' ||
      (n.dataset && n.dataset.selected === 'true');
    const direct = nodes.find(marked);
    if (direct) return direct;
    for (const n of nodes) {
      if (n.querySelector('.selected,.current,[aria-current]:not([aria-current="false"])')) {
        return n;
      }
      let p = n.parentElement;
      for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
        if (p.classList.contains('selected') || p.classList.contains('current')) {
          return n;
        }
      }
    }
    return null;
  }

  function syncCur(el, nodes = moveNodes()) {
    if (!el || !state.marks || tracking) return;
    const selected = selectedNode(nodes);
    if (!selected) return;
    const ply = originalIndex(selected, nodes.indexOf(selected)) + 1;
    if (ply <= 0) return;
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
    const node = nodes.find((n, i) => originalIndex(n, i) === ply - 1);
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

  /* ------------------------------------------------------ review cursor --- */

  let training, trainingParts, trainingLoad, savedRetry;
  async function prepareRetry(payload) {
    try {
      trainingLoad ||= Promise.all(['training.js', 'training-ui.js', 'training-storage.js']
        .map(name => import(chrome.runtime.getURL(name)))).catch(err => { trainingLoad = null; throw err; });
      const [model, ui, backing] = await trainingLoad;
      if (payload !== state.payload) return;
      trainingParts = model;
      training ||= ui.createTraining({
        valid: ctx => !!ctx && reviewOpen && alive() && state.payload === ctx.payload && state.key === ctx.game &&
          location.href === ctx.url && boardEl() === ctx.board && model.reviewRoute(location.pathname),
        async verify(ctx, observed) {
          const current = observed === undefined ? await boardPgn() : observed;
          return !!storageModule && isFinished(current?.pgn) && isFinished(ctx.payload.pgn) &&
            storageModule.analysisIdentity(current.pgn) === storageModule.analysisIdentity(ctx.payload.pgn) &&
            location.href === ctx.url;
        },
        modeChanged: () => { lastSnapshot = ''; paint(); probePosition(); },
        seek(p) { if (p.main) goToBoard(p.ply - 1); lastSnapshot = ''; probePosition(); },
        restore(ctx) { if (ctx.original?.main) goToBoard(ctx.original.ply); },
        send: async msg => chrome.runtime.sendMessage(msg),
      });
      const sessions = await backing.readRetries(state.key);
      if (payload !== state.payload) return;
      savedRetry = sessions.some(s => s.status !== 'finished');
      paint();
    } catch (err) {
      if (alive()) console.warn('[AdiNalysis] retry training unavailable', err);
    }
  }

  function openRetry(individual) {
    if (!training || !state.payload || !trainingParts.reviewRoute(location.pathname) || !isFinished(state.payload.pgn)) return;
    const data = state.payload;
    const current = tree?.current;
    const candidate = individual ? trainingParts.retryPosition(branch || tree?.main[state.cur], state.depth) : null;
    if (individual && !candidate) return;
    const user = data.reviewer?.toLowerCase();
    const mine = user && ['w', 'b'].find(side => playerName(side).toLowerCase() === user);
    exitPlayback('silent');
    cancelBranch();
    training.open({
      game: state.key, payload: data, original: current, url: location.href, board: boardEl(),
      mine, flipped: boardFlipped(boardEl()), nativeAvailable: tracking && !!nativeFen,
      candidates: tree?.main.flatMap(n => {
        const p = trainingParts.retryPosition(n, state.depth);
        return p ? [p] : [];
      }) || [],
    }, candidate).catch(err => { training.close(); console.warn('[AdiNalysis] retry setup failed', err); });
  }

  // state.cur, state.marks and state.evals always describe the played game.
  // The cursor can temporarily point at a different edge, or at nothing while
  // the board is changing. Never fall through to a same-index mainline score.
  let tree = null;
  let readPlacement = null;
  let tracking = false;
  let checking = false;
  let branch = null;
  let explainModule = null;
  let contModule = null;
  const explainCache = new Map();
  const EXPLAIN_CACHE_MAX = 600;
  let variationNodes = new WeakMap();
  let request = null;
  let probeId = 0;
  let probeTimer;
  let lastSnapshot = '';
  let watchedBoard = null;
  let indexedPgn = null;

  /* -------------------------------------------- continuation playback --- */

  // Playback state is one object or null: either a continuation is being
  // demonstrated on the real board, or the inspector is back to normal.
  let playback = null;
  let playbackIntent = null;   // waiting for the board to reach the start position
  let intentTimer = null;
  let flashNote = null;        // transient inspector message {text, timer}
  let playbackUnavailable = false;
  let contReq = null;          // one pending offscreen continuation request
  let boardSeq = 0;
  let nativeFen = null;
  const boardWaiters = new Map();   // board-move / board-nav replies
  const capWaiters = new Map();
  const lineCache = new Map();      // `${depth}:${count}:${fen}` -> validated lines
  const linePackCache = new WeakMap(); // node -> {pack, lines} for the action buttons

  const cursorMark = () => checking ? null : branch ? branch.mark : state.marks?.[state.cur - 1];
  const cursorEval = () => checking ? null : branch ? branch.evaluation : state.evals?.[state.cur];
  const evalBeforeCursor = () => branch ? branch.before : state.evals?.[Math.max(0, state.cur - 1)];

  function cancelBranch() {
    if (!request) return;
    clearTimeout(request.timer);
    if (request.sent && alive()) {
      chrome.runtime.sendMessage({ type: 'variation-cancel', id: request.id }).catch(() => {});
    }
    request = null;
  }

  function stopTracking() {
    exitPlayback('silent');
    clearTimeout(flashNote?.timer);
    flashNote = null;
    playbackUnavailable = false;
    cancelBranch();
    clearInterval(probeTimer);
    probeId++;
    tracking = checking = false;
    tree = branch = watchedBoard = null;
    indexedPgn = null;
    nativeFen = null;
    lastSnapshot = '';
    variationNodes = new WeakMap();
    navGuardStale.length = 0;
  }

  async function startTracking() {
    const marks = state.marks;
    tracking = checking = true;
    try {
      const [positions, explain, cont] = await Promise.all([
        import(chrome.runtime.getURL('positions.js')),
        import(chrome.runtime.getURL('explain.js')).catch((error) => {
          console.warn('[AdiNalysis] Explanations unavailable', error);
          return null;
        }),
        import(chrome.runtime.getURL('continuation.js')).catch((error) => {
          console.warn('[AdiNalysis] Continuations unavailable', error);
          return null;
        }),
      ]);
      if (marks !== state.marks) return;
      if (explain) explainModule = explain;
      if (cont) contModule = cont;
      const { ReviewTree, renderedPlacement } = positions;
      tree = new ReviewTree(state.payload.pgn, marks, state.evals);
      readPlacement = renderedPlacement;
      probePosition();
      // Some builds only update the game object, without a DOM mutation.
      probeTimer = setInterval(probePosition, 200);
    } catch (error) {
      if (marks !== state.marks) return;
      console.warn('[AdiNalysis] Board tracking unavailable', error);
      tracking = checking = false;
      paint();
    }
  }

  function invalidatePosition() {
    if (checking) return;
    checking = true;
    branch = null;
    lastSnapshot = '';
    cancelBranch();
    document.querySelector('#ccr-sum .ccr-tip')?.classList.remove('on');
    paint();
  }

  function probePosition() {
    training?.guard();
    if (!tree || !alive()) return;
    const board = boardEl();
    if (!board || location.pathname !== new URL(state.payload.url).pathname) {
      exitPlayback('silent');
      probeId++;
      invalidatePosition();
      return;
    }
    if (watchedBoard && watchedBoard !== board) playbackUnavailable = false;
    watchedBoard = board;
    window.postMessage({ source: TAG, type: 'get-position', id: ++probeId }, location.origin);
  }

  function scheduleBranch(node) {
    const path = tree.pending(node);
    const parent = path[0].parent;
    const job = { id: crypto.randomUUID(), node, path };
    request = job;
    // Let rapid scrubbing settle. If the player makes several moves during a
    // search the next request includes every still-ungraded edge in order.
    job.timer = setTimeout(() => {
      if (request !== job || branch !== node || !alive()) return;
      job.sent = true;
      chrome.runtime.sendMessage({
        type: 'variation', id: job.id, fen: parent.fen, before: parent.evaluation,
        previousLoss: parent.mark?.loss, line: path.map(n => n.uci), depth: state.depth,
      }).catch(() => finishBranch({ type: 'variation-error', id: job.id }));
    }, 75);
  }

  function finishBranch(msg) {
    if (!request || request.id !== msg.id || request.node !== branch || !tree) return;
    // Re-read the actual position before committing an asynchronous result:
    // a board change may have happened since the last observer callback.
    request.result = msg;
    probePosition();
  }

  function applyBranch(node) {
    if (request?.node !== node || !request.result) return false;
    const { path, result } = request;
    request = null;
    if (result.type === 'variation-error' || result.fen !== path[0].parent.fen ||
        result.after !== node.fen || result.evals?.length !== path.length + 1 ||
        result.marks?.length !== path.length || path.some((n, i) => n.uci !== result.marks[i].uci)) {
      node.error = 'Variation analysis failed. Revisit this move to retry.';
      return true;
    }
    path.forEach((n, i) => {
      n.before = result.evals[i];
      n.evaluation = result.evals[i + 1];
      n.mark = result.marks[i];
    });
    return true;
  }

  /* --------------------------------------------- continuation engine --- */

  const PLAY_NOTES = {
    'no-board': 'No chess.com board was found for playback.',
    unsupported: 'This board does not expose a native move API, so the line cannot be played automatically.',
    rejected: 'The board rejected the continuation move — playback stopped to stay in sync.',
    error: 'The board raised an error while playing the move — playback stopped.',
    stale: 'The board position could not be confirmed after the move.',
    'no-response': 'The board did not respond to the playback command.',
    'game-changed': 'The board changed its exported played game. Playback stopped.',
    nav: 'Native board navigation was not confirmed — use Chess.com\u2019s move list to step back.',
  };

  const posMatches = (a, b) => typeof a === 'string' &&
    (a === b || contModule.canonicalFen(a) === b);
  const beforeOnBoard = node => posMatches(nativeFen, node.fen) ? nativeFen : node.fen;

  // Engine pack for a position node: mainline packs live in state.evals,
  // variation packs on the node itself (filled when the branch was explored).
  function evalPackAt(node) {
    if (!node) return null;
    const pack = node.main ? state.evals?.[node.ply] : node.evaluation;
    return pack || null;
  }

  function linesForNode(node, pack) {
    if (!contModule || !node || !pack) return [];
    const expanded = lineCache.get(`${state.depth}:3:${node.fen}`);
    if (expanded?.length) return expanded;
    const hit = linePackCache.get(node);
    if (hit && hit.pack === pack) return hit.lines;
    const lines = contModule.packLines(node.fen, pack) || [];
    linePackCache.set(node, { pack, lines });
    return lines;
  }

  // Which continuation actions the inspector offers for the displayed move.
  // A bad move shows best line (before it) + consequence (after it); for a
  // good move the "best continuation from here" replaces the consequence.
  function continuationActions() {
    if (!contModule || !tree || !state.marks || !tracking) return null;
    const edge = branch ?? (state.cur > 0 ? tree.main[state.cur] : null);
    const here = branch ?? tree.main[state.cur] ?? null;
    if (!here) return null;
    const bad = !!(edge && BAD.includes(edge.mark?.cls) &&
      (branch || edge.san === state.marks[state.cur - 1]?.san));
    const bestOrigin = contModule.originFor(edge, here, 'best');
    const bestPack = edge ? evalPackAt(bestOrigin) : null;
    const consePack = bad ? evalPackAt(edge) : null;
    const herePack = evalPackAt(here);
    return {
      edge,
      best: edge && bestPack ? { origin: bestOrigin, lines: linesForNode(bestOrigin, bestPack) } : null,
      consequence: bad && consePack ? { origin: contModule.originFor(edge, here, 'consequence'), lines: linesForNode(edge, consePack) } : null,
      here: herePack ? { origin: here, lines: linesForNode(here, herePack) } : null,
    };
  }

  function continuationButtons() {
    const act = continuationActions();
    const disabled = playbackUnavailable ? ' disabled aria-disabled="true"' : '';
    const na = ' (native board playback unavailable on this page)';
    const btn = (kind, label, title) =>
      `<button type="button" class="ccr-act" data-kind="${kind}"${disabled} title="${esc(title + (playbackUnavailable ? na : ''))}">▶ ${esc(label)}</button>`;
    const best = act?.best?.lines[0]?.rank === 1
      ? btn('best', 'Show best line', 'Play the engine’s recommendation from before this move') : '';
    const other = act?.consequence?.lines[0]?.rank === 1
      ? btn('consequence', 'Show consequence', 'Play the opponent’s strongest response to this move')
      : act?.here?.lines[0]?.rank === 1
        ? btn('here', 'Show best continuation', 'Play the engine’s best continuation from this position') : '';
    const groups = playbackUnavailable ? [
      ['Before the move', act?.best],
      [act?.consequence ? 'Consequence' : 'From this position', act?.consequence || act?.here],
    ].filter(([, entry]) => entry?.lines.length) : [];
    const fallback = groups.length ? `<details class="ccr-static-lines"><summary>Read engine lines (board playback unavailable)</summary>${
      groups.map(([label, entry]) => `<p><b>${label}</b></p>${entry.lines.map(line => {
        const san = contModule.formatTokens(entry.origin.fen, line.moves).map(t =>
          (t.white || t.i === 0 ? `${t.label} ` : '') + t.san).join(' ');
        return `<p><b>#${line.rank} ${esc(line.text || '')}</b> · ${esc(san)}</p>`;
      }).join('')}`).join('')
    }</details>` : '';
    return { best, other, fallback };
  }

  function flashInspect(text) {
    clearTimeout(flashNote?.timer);
    flashNote = { text, timer: setTimeout(() => { flashNote = null; paint(); }, 3500) };
    paint();
  }

  /* ----------------------------------------- page bridge (playback) --- */

  function boardSend(payload) {
    return new Promise((resolve) => {
      if (!alive()) return resolve(null);
      const id = 'b' + (++boardSeq);
      const timer = setTimeout(() => {
        if (boardWaiters.delete(id)) resolve({ ok: false, reason: 'no-response' });
      }, 2500);
      boardWaiters.set(id, reply => {
        clearTimeout(timer);
        resolve(reply);
      });
      window.postMessage({ source: TAG, id, ...payload }, location.origin);
    });
  }

  const boardMove = (node) => {
    const uci = String(node.uci || '');
    return boardSend({ type: 'board-move', from: uci.slice(0, 2), to: uci.slice(2, 4),
      promotion: uci[4] || undefined, before: beforeOnBoard(node.parent), url: state.payload.url });
  };

  const boardNav = (key, from = tree.current) =>
    boardSend({ type: 'board-nav', key, before: beforeOnBoard(from), url: state.payload.url });

  function probeCapabilities() {
    return new Promise((resolve) => {
      if (!alive()) return resolve(null);
      const id = 'c' + (++boardSeq);
      const timer = setTimeout(() => { if (capWaiters.delete(id)) resolve(null); }, 1500);
      capWaiters.set(id, reply => {
        clearTimeout(timer);
        resolve(reply);
      });
      window.postMessage({ source: TAG, type: 'board-capabilities', id }, location.origin);
    });
  }

  // Resolve when the tracked board reaches `node` (probe-driven), so commands
  // whose FEN read lagged behind still confirm.
  function expectNode(node, ms = 1600) {
    return new Promise((resolve) => {
      if (!playback || !tree || !node) return resolve(false);
      const session = playback;
      if (!checking && tree.current === node) return resolve(true);
      probePosition();
      const deadline = Date.now() + ms;
      const check = setInterval(() => {
        if (playback !== session || !tree) { clearInterval(check); resolve(false); return; }
        if (!checking && tree.current === node) {
          clearInterval(check);
          resolve(true);
        } else if (Date.now() > deadline) {
          clearInterval(check);
          resolve(false);
        }
      }, 80);
    });
  }

  function setPlaybackExpect(node) {
    if (!playback) return;
    playback.expect = { node, until: Date.now() + 2500 };
  }

  /* --------------------------------------------- playback controller --- */

  // On-demand engine lines from the offscreen document, cached per FEN.
  function requestLines(fen, count) {
    return new Promise((resolve) => {
      if (!contModule || !fen || !alive()) return resolve(null);
      const key = `${state.depth}:${count}:${fen}`;
      if (lineCache.has(key)) {
        const hit = lineCache.get(key);
        lineCache.delete(key);
        lineCache.set(key, hit);
        return resolve(hit);
      }
      const id = crypto.randomUUID();
      contReq = {
        id, fen,
        resolve: (lines) => {
          if (lines?.length) {
            if (lineCache.size >= 64) lineCache.delete(lineCache.keys().next().value);
            lineCache.set(key, lines);
          }
          resolve(lines);
        },
        timer: setTimeout(() => {
          if (contReq?.id === id) cancelContinuation();
        }, 45000),
      };
      chrome.runtime.sendMessage({ type: 'variation', continuation: true, id, fen, count, depth: state.depth })
        .catch(() => {
          if (contReq?.id === id) { clearTimeout(contReq.timer); contReq = null; resolve(null); }
        });
    });
  }

  function cancelContinuation() {
    const id = contReq?.id;
    if (contReq) {
      clearTimeout(contReq.timer);
      const { resolve } = contReq;
      contReq = null;
      resolve(null);
    }
    if (id && alive()) chrome.runtime.sendMessage({ type: 'variation-cancel', continuation: true, id }).catch(() => {});
  }

  function exitPlayback(reason) {
    cancelContinuation();
    for (const waiter of boardWaiters.values()) waiter(null);
    for (const waiter of capWaiters.values()) waiter(null);
    boardWaiters.clear();
    capWaiters.clear();
    if (playback) {
      clearTimeout(playback.timer);
      playback = null;
      lastSnapshot = '';
      if (tree && alive()) probePosition();
    }
    if (playbackIntent) {
      clearTimeout(intentTimer);
      intentTimer = null;
      playbackIntent = null;
    }
    if (reason !== 'silent') paint();
  }

  function failPlayback(reason) {
    if (!playback) return;
    clearTimeout(playback.timer);
    cancelContinuation();
    playback.busy = false;
    playback.paused = true;
    playback.stage = 'failed';
    playback.note = PLAY_NOTES[reason] || PLAY_NOTES.rejected;
    paint();
  }

  function materializeNodes(origin, moves) {
    const nodes = [];
    let parent = origin;
    for (const m of moves) {
      const next = tree.child(parent, m.uci);
      if (!next) break;   // chess.js already validated the line; stay honest if it drifts
      nodes.push(next);
      parent = next;
    }
    return nodes;
  }

  function beginPlayback(intent) {
    if (!tree || !contModule) return;
    const line = intent.lines?.[intent.lineIdx ?? 0];
    if (!line?.moves?.length) return;
    const nodes = materializeNodes(intent.origin, line.moves);
    if (!nodes.length) {
      flashInspect('This continuation is no longer playable from the current position.');
      return;
    }
    playback = {
      origin: intent.origin,
      original: intent.original,
      kind: intent.kind,
      lines: intent.lines,
      lineIdx: intent.lineIdx ?? 0,
      line: { ...line, moves: line.moves.slice(0, nodes.length) },
      nodes,
      step: 0,
      paused: false,
      speed: 1,
      timer: null,
      stage: 'play',
      note: nodes.length < line.moves.length || !line.complete ? 'Only the legal part of this line is shown.' : null,
      busy: false,
      busyLines: false,
      busyExt: false,
      expect: null,
    };
    cancelBranch();   // playback supplies the moves itself; no branch search
    probePosition();
    paint();
    scheduleStep(700);
  }

  function scheduleStep(ms) {
    if (!playback) return;
    clearTimeout(playback.timer);
    playback.timer = setTimeout(stepTick, ms);
  }

  async function transport(run) {
    const session = playback;
    if (!session || session.busy || session.locked) return;
    session.locked = true;
    cancelContinuation();
    clearTimeout(session.timer);
    try { await run(); }
    catch { if (playback === session) failPlayback('error'); }
    finally { session.locked = false; }
  }

  function stepTick() {
    if (!playback || playback.paused || playback.stage !== 'play') return;
    if (playback.busy) return;
    if (playback.step >= playback.nodes.length) { endLine(); return; }
    doMove(playback.nodes[playback.step]);
  }

  async function doMove(node) {
    if (!playback || playback.busy) return;
    // Hard post-game guarantee: never send moves during an active game.
    if (!isFinished(state.payload?.pgn)) { exitPlayback('safety'); return; }
    const session = playback;
    session.busy = true;
    setPlaybackExpect(node);   // whitelisted before the move lands (probe races)
    const res = await boardMove(node);
    if (playback !== session) return;
    if (!res?.ok) { failPlayback(res?.reason || 'no-response'); return; }
    if (!posMatches(res.fen, node.fen)) {
      // The page's own FEN read can lag its move: confirm via tracking.
      const ok = await expectNode(node, 1300);
      if (playback !== session) return;
      if (!ok) { failPlayback('stale'); return; }
    }
    session.step += 1;
    session.busy = false;
    if (session.step === session.nodes.length) { probePosition(); endLine(); return; }
    paint();
    probePosition();
    scheduleStep(800 / session.speed);
  }

  // Step backwards inside the played line, one confirmed board-nav at a time.
  async function gotoStep(target) {
    const session = playback;
    if (!session) return false;
    while (playback === session && session.step > target) {
      const dest = session.step - 1 === 0 ? session.origin : session.nodes[session.step - 2];
      // Whitelist the destination before the key event: the probe may see the
      // new position before this response is processed.
      setPlaybackExpect(dest);
      const res = await boardNav('left', session.nodes[session.step - 1]);
      if (playback !== session) return false;
      if (res?.ok && posMatches(res.fen, dest.fen)) {
        session.step -= 1;
        paint();
        probePosition();
        continue;
      }
      const ok = await expectNode(dest, 1600);
      if (playback !== session) return false;
      if (!ok) { failPlayback('nav'); return false; }
      session.step -= 1;
      paint();
    }
    return playback === session;
  }

  async function jumpToOrigin() {
    const session = playback;
    if (!session) return false;
    if (tree.current === session.origin && !session.step) {
      session.step = 0;
      return true;
    }
    // A mainline start position is one click away on chess.com's own move list.
    if (session.origin.main && session.origin.ply >= 1) {
      setPlaybackExpect(session.origin);
      goToBoard(session.origin.ply);
      const ok = await expectNode(session.origin, 2200);
      if (ok) session.step = 0;
      return ok;
    }
    if (!await gotoStep(0) || playback !== session) return false;
    return await expectNode(session.origin);
  }

  // Seek to the position after continuation move `index` (0 = origin).
  async function playTo(index) {
    if (!playback) return;
    const session = playback;
    session.paused = true;
    clearTimeout(session.timer);
    index = Math.max(0, Math.min(session.nodes.length, index | 0));
    if (index === session.step) { paint(); return; }
    if (index < session.step) {
      const ok = await gotoStep(index);
      if (playback !== session) return;
      if (!ok) return;
      session.stage = 'play';
      if (session.step >= session.nodes.length) endLine();
      else if (!session.paused) scheduleStep(400);
      else paint();
      return;
    }
    session.stage = 'play';
    while (playback === session && session.step < index) {
      const node = session.nodes[session.step];
      session.busy = true;
      setPlaybackExpect(node);
      const res = await boardMove(node);
      if (playback !== session) return;
      if (!res?.ok) { failPlayback(res?.reason || 'no-response'); return; }
      if (!posMatches(res.fen, node.fen)) {
        const ok = await expectNode(node, 1300);
        if (playback !== session) return;
        if (!ok) { failPlayback('stale'); return; }
      }
      session.step += 1;
      session.busy = false;
      paint();
      probePosition();
      if (session.step < index) await new Promise((r) => setTimeout(r, 120));
    }
    if (playback !== session) return;
    if (session.step >= session.nodes.length) endLine();
    else if (!session.paused) scheduleStep(800 / session.speed);
    else paint();
  }

  function endLine() {
    if (!playback) return;
    clearTimeout(playback.timer);
    playback.stage = 'ended';
    playback.busy = false;
    if (playback.line.terminal === 'mate') playback.note = 'Line ends in checkmate.';
    else if (playback.line.terminal) playback.note = 'Line ends in a draw.';
    paint();
  }

  function togglePlay() {
    if (!playback || playback.locked || playback.stage === 'failed') return;
    playback.paused = !playback.paused;
    if (playback.paused) {
      clearTimeout(playback.timer);
    } else {
      playback.stage = 'play';
      if (playback.note && !/deeper|replayed|Additional|Requesting|Extending|ends in/.test(playback.note)) {
        playback.note = null;
      }
      scheduleStep(300);
    }
    paint();
  }

  async function restartLine() {
    if (!playback) return;
    const session = playback;
    clearTimeout(session.timer);
    session.paused = false;
    session.stage = 'play';
    session.note = null;
    paint();
    if (session.step > 0) {
      const ok = await jumpToOrigin();
      if (playback !== session) return;
      if (!ok) { failPlayback('nav'); return; }
    }
    scheduleStep(400);
  }

  async function returnToOrigin() {
    if (!playback) return;
    const session = playback;
    clearTimeout(session.timer);
    session.stage = 'restore';
    session.note = null;
    paint();
    let ok = (!session.step && tree.current === session.original) || await jumpToOrigin();
    if (ok && playback === session && tree.current !== session.original) {
      if (session.original.main) {
        goToBoard(session.original.ply);
      } else {
        const reply = await boardMove(session.original);
        if (playback !== session) return;
        ok = !!reply?.ok;
      }
      if (ok) ok = await expectNode(session.original);
    }
    if (playback !== session) return;
    if (ok) exitPlayback('returned');
    else { session.stage = 'failed'; session.note = PLAY_NOTES.nav; paint(); }
  }

  async function switchLine(idx, autoplay = true) {
    if (!playback) return;
    const session = playback;
    idx = Math.max(0, Math.min(session.lines.length - 1, idx | 0));
    if (idx === session.lineIdx && session.stage !== 'failed') return true;
    clearTimeout(session.timer);
    session.busy = false;
    paint();
    if (session.step || tree.current !== session.origin) {
      const ok = await jumpToOrigin();
      if (playback !== session) return;
      if (!ok) { failPlayback('nav'); return; }
    }
    const line = session.lines[idx];
    const nodes = materializeNodes(session.origin, line.moves);
    if (!nodes.length) { flashInspect('This line is no longer playable from the original position.'); return; }
    session.lineIdx = idx;
    session.line = { ...line, moves: line.moves.slice(0, nodes.length) };
    session.nodes = nodes;
    session.step = 0;
    session.paused = !autoplay;
    session.stage = 'play';
    session.note = nodes.length < line.moves.length ? 'Part of this line could not be replayed legally.' : null;
    probePosition();
    paint();
    if (autoplay) scheduleStep(400);
    return true;
  }

  function mergeLines(session, fetched) {
    const played = session.nodes.slice(0, session.step);
    let idx = fetched.findIndex((l) => l.uci[0] === session.lines[session.lineIdx]?.uci?.[0]);
    if (idx < 0) idx = 0;
    const line = fetched[idx];
    const nodes = materializeNodes(session.origin, line.moves);
    const matches = session.step <= nodes.length &&
      played.every((n, i) => line.uci[i] === n.uci);
    session.lines = fetched;
    session.lineIdx = idx;
    session.line = { ...line, moves: line.moves.slice(0, nodes.length) };
    session.nodes = nodes;
    if (matches) {
      session.note = null;
    } else {
      session.step = 0;
      session.note = 'Line updated — playback restarts from the original position.';
    }
  }

  async function moreLines() {
    if (!playback || playback.busyLines || playback.busyExt) return;
    const session = playback;
    session.busyLines = true;
    session.paused = true;
    clearTimeout(session.timer);
    session.note = 'Requesting additional engine lines…';
    paint();
    const fetched = await requestLines(session.origin.fen, 3);
    if (playback !== session) return;
    session.busyLines = false;
    if (session.locked) return;
    if (!fetched?.length) {
      session.note = 'No additional engine lines are available.';
      paint();
      return;
    }
    await transport(async () => {
      if (!fetched.some(l => session.nodes.slice(0, session.step).every((n, i) => n.uci === l.uci[i]))) {
        if (!await jumpToOrigin()) { if (playback === session) failPlayback('nav'); return; }
        if (playback !== session) return;
      }
      mergeLines(session, fetched);
      paint();
    });
  }

  // Play deeper from the final position: reuse any cached pack there, else
  // request one continuation search (cached) — never past a terminal position.
  async function extendLine() {
    if (!playback || playback.stage !== 'ended' ||
        !playback.nodes.length || playback.step !== playback.nodes.length) return;
    const session = playback;
    if (session.line.terminal || session.busyExt || session.busyLines) return;
    const last = session.nodes[session.nodes.length - 1];
    session.busyExt = true;
    session.note = 'Extending the line…';
    paint();
    const pack = evalPackAt(last);
    let seg = pack ? contModule.packLines(last.fen, pack, { maxLines: 1 })[0] : null;
    if (!seg) {
      const fetched = await requestLines(last.fen, 1);
      seg = fetched?.[0] ?? null;
    }
    if (playback !== session) return;
    session.busyExt = false;
    if (session.locked) return;
    if (!seg?.moves?.length) {
      session.note = 'No deeper continuation is available for this position.';
      paint();
      return;
    }
    let parent = last;
    for (const m of seg.moves) {
      const n = tree.child(parent, m.uci);
      if (!n) break;
      session.nodes.push(n);
      session.line.moves.push(m);
      parent = n;
    }
    session.line.terminal = seg.terminal;
    session.stage = 'play';
    session.note = null;
    paint();
    if (!session.paused) scheduleStep(400);
  }

  async function startContinuation(kind) {
    if (!reviewOpen || !tracking || !tree || checking || !contModule || playback || playbackIntent) return;
    if (!isFinished(state.payload?.pgn)) return;   // hard post-game guarantee
    const original = tree.current;
    const activeTree = tree;
    const caps = await probeCapabilities();
    if (!reviewOpen || activeTree !== tree || tree.current !== original || checking || playback || playbackIntent) return;
    if (!caps || !caps.move) {
      playbackUnavailable = !!caps; // A transient timeout can be retried.
      if (playbackUnavailable) paint();
      else flashInspect('The board did not respond to the playback check. Try again.');
      return;
    }
    playbackUnavailable = false;
    const act = continuationActions();
    const sel = act && Object.hasOwn(act, kind) ? act[kind] : null;
    if (!sel?.lines?.length) {
      flashInspect('No engine line is available for this position yet.');
      return;
    }
    exitPlayback('switch');   // never two playback sessions at once
    const intent = { original, origin: sel.origin, lines: sel.lines, lineIdx: 0, kind };
    if (tree.current === sel.origin) {
      beginPlayback(intent);
    } else {
      playbackIntent = intent;
      intentTimer = setTimeout(() => {
        if (playbackIntent === intent) {
          playbackIntent = null;
          flashInspect('Could not reach the starting position on the board — navigate there and try again.');
        }
      }, 3400);
      navigateToNode(sel.origin);
    }
  }

  // Ask the real board to show the start position of a continuation, using
  // chess.com's own controls only (move-list rows, its keyboard shortcuts).
  function navigateToNode(target) {
    if (!target) return false;
    if (target.main) {
      if (target.ply >= 1) {
        goToBoard(target.ply);
        return true;
      }
      return boardNav('home');
    }
    const nodes = moveNodes();
    const dom = nodes.find((n) => variationNodes.get(n) === target);
    if (dom) {
      try { dom.click(); return true; } catch (_) { /* fall through */ }
    }
    return boardNav('left');
  }

  window.addEventListener('message', async (event) => {
    const data = event.data;
    if (event.source !== window || data?.source !== TAG + '-page') return;
    if (data.type === 'board-result') {
      const waiter = boardWaiters.get(data.id);
      if (waiter) {
        if (data.ok && typeof data.fen === 'string') nativeFen = data.fen;
        boardWaiters.delete(data.id);
        waiter(data);
      }
      return;
    }
    if (data.type === 'capabilities') {
      const waiter = capWaiters.get(data.id);
      if (waiter) {
        capWaiters.delete(data.id);
        waiter(data);
      }
      return;
    }
    if (data.type !== 'position' || !tree || data.id !== probeId || watchedBoard !== boardEl()) return;
    const board = readPlacement(watchedBoard);
    const fen = typeof data.fen === 'string' ? data.fen : null;
    nativeFen = fen;
    const line = Array.isArray(data.line) ? data.line : null;
    const signature = JSON.stringify([board, fen, line, data.last]);
    if (signature === lastSnapshot && !request?.result) return;
    lastSnapshot = signature;
    const nodes = moveNodes();
    const selected = selectedNode(nodes);
    const index = selected ? originalIndex(selected, nodes.indexOf(selected)) : -1;
    const ply = index < 0 ? null : index + 1;
    if (!board && !fen && !line) {
      // Legacy layouts with only a selected move marker still support normal
      // game review. Never invent a variation position from its ply number.
      if (tracking && tree.current !== tree.main.at(-1)) { invalidatePosition(); return; }
      tracking = checking = false;
      paint();
      return;
    }
    tracking = true;
    const snapshot = { board, fen, line, last: data.last, ply };
    let node = tree.resolve(snapshot);
    if (!node && (board || fen)) {
      invalidatePosition();
      // The variation tree in getPGN may not have caught up yet. Allow the
      // next probe to retry even if the board state itself is unchanged.
      lastSnapshot = '';
      const source = await boardPgn();
      if (!tree || data.id !== probeId) return;
      if (!source?.pgn) { lastSnapshot = ''; return; }
      if (source.pgn !== indexedPgn && isFinished(source.pgn)) {
        indexedPgn = source.pgn;
        tree.indexPgn(indexedPgn);
        node = tree.resolve(snapshot);
      }
    }
    if (!node) { training?.snapshot(snapshot); lastSnapshot = ''; invalidatePosition(); return; }
    const changed = checking || node !== tree.current;

    // A pending continuation starts as soon as the board reaches its origin.
    if (playbackIntent && node === playbackIntent.origin) {
      const intent = playbackIntent;
      clearTimeout(intentTimer);
      intentTimer = null;
      playbackIntent = null;
      cancelBranch();
      checking = false;
      tree.current = node;
      branch = node.main ? null : node;
      if (node.main) state.cur = node.ply;
      beginPlayback(intent);
      return;
    }

    // Anything that moves the board somewhere we didn't take it stops the
    // playback: a manual move, a drag, a jump elsewhere in the game.
    if (playback && playback.stage !== 'restore') {
      const at = playback.step === 0 ? playback.origin : playback.nodes[playback.step - 1];
      const expected = playback.expect?.until >= Date.now() ? playback.expect.node : null;
      if (node !== at && node !== expected) {
        exitPlayback('interrupted');
      } else if (playback?.expect && node === playback.expect.node) {
        playback.expect = null;
      }
    } else if (playback?.expect && node === playback.expect.node) {
      playback.expect = null;
    }

    if (changed) {
      cancelBranch();
      checking = false;
      tree.current = node;
      branch = node.main ? null : node;
      if (node.main) state.cur = node.ply;
      else if (!node.mark && !training?.active() && !(playback && playback.nodes.includes(node))) {
        node.error = null;
        scheduleBranch(node);
      }
    }
    if (!changed && reviewOpen && branch && !branch.mark && !branch.error &&
        !request && !playback && !playbackIntent && !training?.active()) scheduleBranch(branch);
    if (selected && nodeSan(selected) === node.san) {
      if (branch && index < 0) variationNodes.set(selected, node);
      else variationNodes.delete(selected);
    }
    training?.snapshot({ ...snapshot, node, evaluation: node.evaluation, depth: state.depth });
    if (applyBranch(node) || changed) paint();
  });

  /* ------------------------------------------------------------- analysis --- */

  // A finished game never changes, so a cached report is always valid.
  // Checks both the stable mainline key and pre-v0.11.2 raw-PGN fallback key.
  async function cachedAnalysis(id, fallbackId, pgn) {
    const store = await loadStorage();
    if (store) return store.loadGameCache(id, undefined, fallbackId, pgn);
    try {
      const keys = ['game_' + id];
      if (fallbackId && fallbackId !== id) keys.push('game_' + fallbackId);
      const raw = await chrome.storage.local.get(keys);
      for (const key of keys) {
        const a = raw[key] && raw[key].analysis;
        if (raw[key]?.pgn === pgn && a && a.engine === 'sf17-wintr5' &&
            Array.isArray(a.marks) && a.marks.length && a.evals?.length === a.marks.length + 1) {
          return a;
        }
      }
      return null;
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
    savedRetry = false;
    loadStorage().then(() => prepareRetry(payload)).catch(() => {});
    paint();

    const cached = await cachedAnalysis(payload.id, payload.legacyId || null, payload.pgn);
    if (state.key !== myKey) return;   // user switched games mid-start
    if (cached) {
      state.status = 'done';
      state.marks = cached.marks;
      state.labels = LABELS;
      state.evals = cached.evals;
      state.accuracy = cached.accuracy || null;
      if (cached.depth) state.depth = cached.depth;
      state.cur = cached.marks.length;
      startTracking();
      paint();
      return;
    }

    if (state.key !== myKey) return;
    if (!alive()) return;
    state.pendingPgn = payload.pgn;
    try {
      chrome.runtime.sendMessage({ type: 'analyze', pgn: payload.pgn, depth: 17, payload }).catch(() => {});
    } catch (_) { /* extension reloaded */ }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.training || msg.type === 'retry-saved') {
      training?.receive(msg).catch(() => {});
      return;
    }
    if (msg.continuation && (msg.type === 'variation-done' || msg.type === 'variation-error')) {
      if (contReq && contReq.id === msg.id && (!msg.fen || msg.fen === contReq.fen)) {
        const lines = msg.type === 'variation-done' && Array.isArray(msg.lines) && msg.lines.length
          ? contModule.packLines(msg.fen, { contLines: msg.lines })   // validate + replay
          : null;
        clearTimeout(contReq.timer);
        const { resolve } = contReq;
        contReq = null;
        resolve(lines);
      }
      return;
    }
    if (msg.type === 'variation-done' || msg.type === 'variation-error') {
      finishBranch(msg);
      return;
    }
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
      startTracking();
      paint();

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
    state.depth = 17;
    state.cur = 0;
    state.error = null;
    state.pendingPgn = null;
  }

  // Full clear for a game switch: stop the engine, drop the state, and take
  // every piece of our UI off the page (panel, move-list dots, current-move
  // outline, board badge) so nothing from the old game lingers.
  function clearReview() {
    training?.close();
    stopTracking();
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
    training?.guard();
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
      if (training?.active()) await training.check(fromBoard || null);
      if (!pgn) {
        // Board present but no PGN yet: usually a navigation in flight.
        // Only clear after two misses in a row, so a slow board load on
        // the *same* game doesn't cancel a perfectly good analysis.
        if (state.key && ++nullTicks >= 2) { state.key = null; nullTicks = 0; clearReview(); }
        return;
      }
      nullTicks = 0;

      const url = location.href;
      const cur = gameId();

      // chess.com is a SPA: another game reuses the tab. Stop the old
      // analysis and wipe its UI before anything else happens.
      if (!isFinished(pgn) || location.pathname.startsWith('/play')) {
        if (state.key) { state.key = null; clearReview(); }
        return;
      }
      if (!cur) await loadStorage();
      if (location.href !== url) return;
      const key = cur ? `id:${cur.type || ''}:${cur.id}` : 'pgn:' + stableId(pgn);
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

      const payload = await collect(cur, fromBoard);
      if (!isFinished(payload.pgn)) return;
      if (state.key !== key || location.href !== url) return;
      await start(payload);
    } catch (err) {
      if (alive()) console.warn('[AdiNalysis] review setup failed', err);
    } finally {
      busy = false;
    }
  }

  // chess.com re-renders the sidebar constantly; re-apply our dots when it does.
  // Class attributes are watched too, so a manual board flip (which only
  // toggles a `flipped` class) repaints the badge on the mirrored square.
  let pending = null;
  new MutationObserver((records) => {
    if (tree && watchedBoard && records.some(r => watchedBoard.contains(r.target) ||
        r.target.closest?.('.move-list, wc-simple-move-list, .main-line-row'))) {
      const board = readPlacement(watchedBoard);
      if (board && board !== tree.current.board) invalidatePosition();
      probePosition();
    }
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
    training?.nativeNavigation();
    if (!state.marks) return;
    if (playback || playbackIntent) exitPlayback('silent');
    if (tracking) { requestAnimationFrame(probePosition); return; }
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
    if (!e.isTrusted || !state.marks || e.ctrlKey || e.metaKey || e.altKey) return;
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
    if (e.isTrusted && !boardEl()?.contains(e.target)) training?.nativeNavigation();
    if (e.isTrusted && (playback || playbackIntent)) exitPlayback('silent');
    if (tracking) { requestAnimationFrame(probePosition); return; }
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

  document.addEventListener('pointerdown', (e) => {
    if (e.isTrusted && boardEl()?.contains(e.target)) training?.nativeInput();
    if (e.isTrusted && (playback || playbackIntent) && boardEl()?.contains(e.target))
      exitPlayback('silent');
  }, true);
  window.addEventListener('pagehide', () => exitPlayback('silent'));
  window.addEventListener('pagehide', () => training?.close());
  window.addEventListener('popstate', () => training?.guard());

  const timer = setInterval(tick, 2500);
  tick();
})();
