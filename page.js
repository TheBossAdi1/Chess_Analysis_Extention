// Runs in the page's own JS world ("world": "MAIN" in the manifest).
// This is the whole trick: wc-chess-board exposes its game object, so we can
// read the PGN and the flip state without scraping a single pixel.
(() => {
  const TAG = 'adinalysis';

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
