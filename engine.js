// Stockfish (lite, single-threaded WASM) behind a small UCI wrapper.
//
// The extension can't use SharedArrayBuffer, so one engine is stuck on one
// thread. The fix is not threads inside a position, it's N engines working on
// N positions at once — which is exactly the shape of a game review.

export const winFromCp = (cp) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);

export class Engine {
  constructor(hash = 32) {
    this.hash = hash;
    this.worker = new Worker('engine/stockfish-17-lite-single.js');
    this.worker.onmessage = (e) => {
      for (const line of String(e.data).split('\n')) this.#handle(line.trim());
    };
    this.waiters = [];
    this.job = null;
    this.chain = Promise.resolve();
    this.ready = this.#init();
  }

  #send(cmd) { this.worker.postMessage(cmd); }

  #waitFor(token) { return new Promise((resolve) => this.waiters.push({ token, resolve })); }

  async #init() {
    // Register the waiter before sending: in some hosts the reply can arrive
    // synchronously, and a late waiter would hang forever.
    const uci = this.#waitFor('uciok');
    this.#send('uci');
    await uci;
    this.#send(`setoption name Hash value ${this.hash}`);
    const ready = this.#waitFor('readyok');
    this.#send('isready');
    await ready;
  }

  #handle(line) {
    const idx = this.waiters.findIndex((w) => line === w.token);
    if (idx >= 0) this.waiters.splice(idx, 1)[0].resolve();

    if (!this.job) return;

    if (line.startsWith('info ')) {
      const score = line.match(/ score (cp|mate) (-?\d+)/);
      const pv = line.match(/ pv (.+)$/);
      if (!score || !pv) return;
      const multi = line.match(/ multipv (\d+)/);
      const depthM = line.match(/ depth (\d+)/);
      const depth = depthM ? Number(depthM[1]) : 0;
      const key = multi ? Number(multi[1]) : 1;
      // Keep the deepest line seen per MultiPV index (WintrChess'
      // `getTopLine`): a shallower late line must never overwrite it.
      const prev = this.job.lines[key];
      if (prev && prev.depth > depth) return;
      this.job.lines[key] = {
        type: score[1],
        val: Number(score[2]),
        depth,
        pv: pv[1].split(' '),
      };
    } else if (line.startsWith('bestmove')) {
      const job = this.job;
      this.job = null;
      job.resolve(job.lines);
    }
  }

  stop() {
    // Flag first: if the search hasn't reached `go` yet (still in the
    // ucinewgame handshake) there's no job to stop, and analyse() checks
    // this flag before starting one.
    this.cancelRequested = true;
    if (this.job) this.#send('stop');
  }

  // Calls are chained, so concurrent callers queue instead of corrupting state.
  //
  // Every search starts with `ucinewgame`, which clears the transposition
  // table and search histories. Without it, a reused worker's result for a
  // position depends on which other positions it happened to search before
  // (and, in a pool, on timing) — the same game analysed twice gave
  // different evals on ~70% of positions. A depth-limited single-thread
  // search with a cleared hash is a pure function of the FEN, so results
  // are now identical run to run on any machine.
  analyse(fen, { depth = 17, multipv = 2 } = {}) {
    const run = async () => {
      await this.ready;
      if (this.cancelRequested) { this.cancelRequested = false; return {}; }
      const ready = this.#waitFor('readyok');
      this.#send('ucinewgame');
      this.#send('isready');
      await ready;
      if (this.cancelRequested) { this.cancelRequested = false; return {}; }
      return new Promise((resolve) => {
        this.job = { lines: {}, resolve };
        this.#send(`setoption name MultiPV value ${multipv}`);
        this.#send('position fen ' + fen);
        this.#send('go depth ' + depth);
      });
    };
    this.chain = this.chain.then(run, run);
    return this.chain;
  }
}

export class EnginePool {
  constructor(count = 4, hash = 16) {
    this.engines = Array.from({ length: Math.max(1, count) }, () => new Engine(hash));
  }

  get size() { return this.engines.length; }

  // Runs task(engine, item, index) over every item, `size` at a time.
  async map(items, task) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(this.engines.map(async (engine) => {
      while (next < items.length) {
        const i = next++;
        out[i] = await task(engine, items[i], i);
      }
    }));
    return out;
  }

  // Ask every busy engine to finish its current search now (UCI `stop`
  // makes Stockfish reply `bestmove` with the lines it has). Used to cancel
  // an analysis when the user switches games mid-run.
  stopAll() { this.engines.forEach((e) => e.stop()); }

  dispose() { this.engines.forEach((e) => e.worker.terminate()); }
}

export const poolSize = (max = 6) =>
  Math.max(1, Math.min(max, (navigator.hardwareConcurrency || 4) - 1));

/* ------------------------------------------------------------- evals --- */

// Engine lines are relative to the side to move; everything we store is
// relative to White so the graph and the bar never disagree.
export function toEval(line, turn) {
  const sign = turn === 'w' ? 1 : -1;
  if (line.type === 'mate') {
    const mate = sign * line.val;
    return { mate, win: mate > 0 ? 100 : 0, text: (mate > 0 ? '+M' : '-M') + Math.abs(mate) };
  }
  const cp = sign * line.val;
  return { cp, win: winFromCp(cp), text: (cp > 0 ? '+' : '') + (cp / 100).toFixed(1) };
}

export function linesToEval(lines, turn) {
  if (!lines || !lines[1]) return null;
  const ev = toEval(lines[1], turn);
  ev.best = lines[1].pv[0];
  ev.pv = lines[1].pv.slice(0, 8);

  // Every multipv line, White-relative, with its PV. The classifier reads these
  // to spot sacrifices: does a line capture the piece we just moved, and do we
  // fail to recapture it?
  ev.lines = Object.keys(lines)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => {
      const l = toEval(lines[k], turn);
      return { cp: l.cp ?? null, mate: l.mate ?? null, win: l.win, text: l.text, pv: lines[k].pv.slice(0, 12) };
    });

  if (lines[2]) ev.second = toEval(lines[2], turn);
  return ev;
}

export function terminalEval(chess) {
  if (chess.isCheckmate()) {
    const whiteWins = chess.turn() === 'b';
    // cp must agree with the mate score, or the move that delivers mate looks
    // like a 10-pawn blunder to anything averaging centipawn loss.
    return {
      win: whiteWins ? 100 : 0,
      cp: whiteWins ? 1000 : -1000,
      mate: whiteWins ? 1 : -1,
      text: whiteWins ? '+M1' : '-M1',
      terminal: 'mate',
    };
  }
  if (chess.isGameOver()) {
    return { win: 50, cp: 0, text: '0.0', terminal: chess.isStalemate() ? 'stalemate' : 'draw' };
  }
  return null;
}
