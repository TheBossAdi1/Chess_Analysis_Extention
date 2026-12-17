// Runs in the page's own JS world ("world": "MAIN" in the manifest).
// This is the whole trick: wc-chess-board exposes its game object, so we can
// read the PGN and the flip state without scraping a single pixel.
(() => {
  const TAG = 'chess-clock-review';

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    if (!e.data || e.data.source !== TAG || e.data.type !== 'get-pgn') return;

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
