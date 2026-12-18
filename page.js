// Runs in the page's own JS world ("world": "MAIN" in the manifest).
// This is the whole trick: wc-chess-board exposes its game object, so we can
// read the PGN and the flip state without scraping a single pixel.
//
// v0.11.1 adds playback commands for interactive engine continuations. Every
// command is capability-checked and verified: moves are matched against
// getLegalMoves() when the board exposes it, navigation uses chess.com's own
// documented arrow-key shortcuts, and both report the resulting position back
// so the content script can confirm the board really moved. The content
// script only ever asks for this on finished games.
(() => {
  const TAG = 'adinalysis';
  let playbackBoard = null;
  let playbackGame = null;
  let playbackUrl = null;
  let playbackMain = null;

  const NAV_KEYS = { left: 'ArrowLeft', right: 'ArrowRight', home: 'ArrowUp', end: 'ArrowDown' };
  // Never enable the write bridge on a live play surface, even if it is
  // still displaying the PGN of a recently completed game.
  const reviewRoute = () => /^\/(?:analysis(?:\/|$)|game\/(?:(?:live|daily)\/)?\d+(?:\/|$))/
    .test(new URL(location.href).pathname);

  const finished = game => {
    try { return reviewRoute() && /^\[Result "(?:1-0|0-1|1\/2-1\/2)"\]\s*$/m.test(game?.getPGN?.()); }
    catch { return false; }
  };

  function playedGame(game) {
    let nesting = 0, main = '';
    for (const char of String(game.getPGN()).replace(/\{[^}]*\}|;[^\n]*/g, ' ')) {
      if (char === '(') nesting++;
      else if (char === ')') nesting = Math.max(0, nesting - 1);
      else if (!nesting) main += char;
    }
    return main.replace(/\s+/g, ' ').trim();
  }

  // Do not guess missing promotion pieces or send an unlisted move.
  function matchLegal(legal, from, to, promotion) {
    if (!Array.isArray(legal)) return null;
    for (const item of legal) {
      if (!item) continue;
      const uci = typeof item === 'string' ? item : item.uci;
      if (uci === from + to + (promotion || '')) return typeof item === 'object'
        ? { ...item, from, to, promotion } : { from, to, promotion };
      if (item.from === from && item.to === to &&
          (item.promotion || '') === (promotion || '')) {
        return { ...item, from, to, promotion };
      }
    }
    return null;
  }

  // Only requested once the isolated script has a completed game. Different
  // board builds expose either a FEN, a current line, or just rendered pieces.
  function position(game) {
    const read = (method) => {
      try { return game?.[method]?.(); } catch (_) { return null; }
    };
    const current = read('getCurrentMove');
    const position = read('getCurrentPosition') ?? read('getPosition');
    const fen = [read('getFEN'), read('getFen'), position?.fen, position, current?.fen]
      .find((s) => typeof s === 'string' && s.split('/').length === 8);
    // getMoves() may be the full game, so only use it alongside a position.
    const history = read('getHistory') ?? (fen ? read('getMoves') : null);
    const moveText = (m) => {
      if (typeof m === 'string') return m;
      if (typeof m?.uci === 'string') return m.uci;
      if (typeof m?.san === 'string') return m.san;
      return typeof m?.from === 'string' && typeof m.to === 'string'
        ? m.from + m.to + (m.promotion || '') : null;
    };
    const line = Array.isArray(history) ? history.map(moveText) : null;
    return { fen, last: moveText(current), line: line?.every(Boolean) ? line : null };
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    if (!e.data || e.data.source !== TAG) return;
    if (e.data.type === 'get-position') {
      const board = document.querySelector('wc-chess-board, chess-board');
      window.postMessage({ source: TAG + '-page', type: 'position', id: e.data.id,
        ...position(board?.game) }, location.origin);
      return;
    }
    if (e.data.type === 'board-capabilities') {
      const board = document.querySelector('wc-chess-board, chess-board');
      let game = null;
      try { game = board?.game; } catch (_) {}
      const has = (m) => { try { return typeof game?.[m] === 'function'; } catch (_) { return false; } };
      const usable = finished(game) && has('move') && has('getLegalMoves') && !!position(game).fen;
      playbackBoard = usable ? board : null;
      playbackGame = usable ? game : null;
      playbackUrl = usable ? location.href : null;
      playbackMain = usable ? playedGame(game) : null;
      window.postMessage({ source: TAG + '-page', type: 'capabilities', id: e.data.id,
        move: usable, legal: has('getLegalMoves'),
        fen: has('getFEN') || has('getFen') || has('getCurrentPosition') || has('getPosition'),
        pgn: has('getPGN') }, location.origin);
      return;
    }
    if (e.data.type === 'board-move') {
      const out = { source: TAG + '-page', type: 'board-result', id: e.data.id, ok: false };
      const board = document.querySelector('wc-chess-board, chess-board');
      let game = null;
      try { game = board?.game; } catch (_) {}
      if (!game) out.reason = 'no-board';
      else if (!finished(game)) out.reason = 'unfinished';
      else if (board !== playbackBoard || game !== playbackGame || playbackUrl !== location.href ||
          location.href !== e.data.url || position(game).fen !== e.data.before ||
          typeof e.data.before !== 'string') out.reason = 'stale';
      else if (typeof game.move !== 'function' || typeof game.getLegalMoves !== 'function') out.reason = 'unsupported';
      else {
        try {
          if (playedGame(game) !== playbackMain) throw new Error('Review game changed');
          const found = matchLegal(game.getLegalMoves(), e.data.from, e.data.to, e.data.promotion);
          if (!found) out.reason = 'rejected';
          else {
            game.move({ ...found, animate: true, userGenerated: false });
            out.ok = playedGame(game) === playbackMain;
            if (!out.ok) out.reason = 'game-changed';
            Object.assign(out, position(game));
          }
        } catch (_) { out.reason = 'error'; }
      }
      window.postMessage(out, location.origin);
      return;
    }
    if (e.data.type === 'board-nav') {
      const out = { source: TAG + '-page', type: 'board-result', id: e.data.id, ok: false };
      const key = Object.hasOwn(NAV_KEYS, e.data.key) ? NAV_KEYS[e.data.key] : null;
      const board = document.querySelector('wc-chess-board, chess-board');
      const game = board?.game;
      if (!finished(game)) out.reason = 'unfinished';
      else if (board !== playbackBoard || game !== playbackGame || playbackUrl !== location.href ||
          location.href !== e.data.url || position(game).fen !== e.data.before ||
          typeof e.data.before !== 'string') out.reason = 'stale';
      else if (!key) out.reason = 'unsupported';
      else {
        try {
          // Step back/forward through the line with chess.com's own keyboard
          // navigation — no synthetic clicks, no coordinates.
          const init = { key, code: key, bubbles: true, cancelable: true };
          board.dispatchEvent(new KeyboardEvent('keydown', init));
          board.dispatchEvent(new KeyboardEvent('keyup', init));
          out.ok = true;
          // Slower adapters are verified by the content script's position probe.
          Object.assign(out, position(game));
        } catch (_) { out.reason = 'error'; }
      }
      window.postMessage(out, location.origin);
      return;
    }
    if (e.data.type !== 'get-pgn') return;

    const out = { source: TAG + '-page', type: 'pgn', pgn: null, flipped: false, username: null };

    try {
      const board = document.querySelector('wc-chess-board, chess-board');
      const game = board && board.game;
      if (game && typeof game.getPGN === 'function') {
        out.pgn = String(game.getPGN());
        const opts = typeof game.getOptions === 'function' ? game.getOptions() : null;
        out.flipped = !!(opts && opts.flipped);
      }
    } catch (_) {
      /* board not ready or shape changed */
    }

    try {
      const user = window.context && window.context.user;
      if (user && user.username) out.username = String(user.username);
    } catch (_) {
      /* not logged in */
    }

    window.postMessage(out, location.origin);
  });
})();
