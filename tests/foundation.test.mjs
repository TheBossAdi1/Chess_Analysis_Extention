import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Chess } from '../lib/chess.js';
import { see, hangingPieces, cacheStats, SEE_CACHE_MAX } from '../classify.js';
import { buildContext, ctxBoard, overloadedDefenders, soleDefended, detectDiscovered, detectTrapped } from '../tactics.js';
import { detectKingSafety } from '../positional.js';
import { explainMove } from '../explain.js';
import { linesToEval, toEval, terminalEval } from '../engine.js';
import { classify, CLASSES, accuracy } from '../classify.js';
import { pack } from './helpers.mjs';

describe('foundation — positional castling detection fix', () => {
  it('does not treat uncastled kings on f1/f8 or kings with castling rights as castled', () => {
    // White king stepped to f1 (not castled), Black still has a queen.
    const f1Fen = '3qk3/8/8/8/8/8/5PPP/5K2 w - - 0 10';
    const f1Ctx = buildContext(f1Fen, 'h2h3', pack(f1Fen), pack(f1Fen));
    assert.equal(detectKingSafety(f1Ctx), null);

    // Black king stepped to f8 (not castled).
    const f8Fen = '5k2/5ppp/8/8/8/8/8/3QK3 b - - 0 10';
    const f8Ctx = buildContext(f8Fen, 'h7h6', pack(f8Fen), pack(f8Fen));
    assert.equal(detectKingSafety(f8Ctx), null);

    // King on g1 but castling right K still present (edge case) is not castled.
    const rightsFen = '3qk3/8/8/8/8/8/5PPP/6K1 w K - 0 10';
    const rightsCtx = buildContext(rightsFen, 'h2h3', pack(rightsFen), pack(rightsFen));
    assert.equal(detectKingSafety(rightsCtx), null);

    // Genuine castled kingside king (g1, no K right) IS flagged.
    const castledFen = '3qk3/8/8/8/8/8/5PPP/6K1 w - - 0 10';
    const castledCtx = buildContext(castledFen, 'h2h3', pack(castledFen), pack(castledFen));
    assert.equal(detectKingSafety(castledCtx)?.kind, 'king-shield');
  });
});

describe('foundation — single-pass overloadedDefenders and explanation consistency', () => {
  it('overloadedDefenders matches brute-force sole-defender results', () => {
    const fens = [
      '4k3/8/8/8/8/5q2/2N1R1N1/4K3 w - - 0 1',
      '4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16',
      'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQ1RK1 w - - 4 7',
    ];
    for (const fen of fens) {
      const chess = new Chess(fen);
      for (const color of ['w', 'b']) {
        const res = overloadedDefenders(fen, color, chess);
        const expected = chess.board().flat().filter(p => p?.color === color && p.type !== 'k')
          .map(p => ({ defender: { square: p.square, type: p.type }, wards: soleDefended(fen, color, p.square) }))
          .filter(p => p.wards.length >= 2);
        assert.deepEqual(res, expected);
      }
    }
  });

  it('shared boards retain their FEN and history after tactical calls and alternative replay', () => {
    const fen = '4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16';
    const input = {
      fen,
      uci: 'b3b8',
      mark: { cls: 'brilliant', uci: 'b3b8', san: 'Qb8+', from: 'b3', to: 'b8', piece: 'q', color: 'w', loss: 0 },
      before: pack(fen, { mate: 3, win: 100, text: '+M3', pv: ['b3b8', 'd7b8', 'd1d8'] }),
      after: pack('1Q2kb1r/p2n1ppp/4q3/4p1B1/4P3/8/PPP2PPP/2KR4 b k - 1 16', { mate: 2, win: 100, text: '+M2', pv: ['d7b8', 'd1d8'] }),
    };
    const board = new Chess(fen);
    const ctx = buildContext(fen, input.uci, input.before, input.after, null, board);
    const after = ctxBoard(ctx, 'after');
    const snapshot = [board, after].map(c => [c.fen(), c.history()]);
    const frozen = Object.freeze({ fen, afterFen: ctx.afterFen });
    assert.equal(ctxBoard(frozen, 'before'), ctxBoard(frozen, 'before'));
    assert.equal(ctxBoard(frozen, 'after').fen(), ctx.afterFen);
    detectDiscovered(ctx);
    detectTrapped(ctx);
    const alt = buildContext(fen, 'b3a4', input.before, null, null, board);
    assert.ok(alt);
    assert.deepEqual([board, after].map(c => [c.fen(), c.history()]), snapshot);
    assert.deepEqual(explainMove(input), explainMove(input));
  });
});

describe('foundation — bounded LRU cache eviction', () => {
  it('seeCache evicts oldest entries smoothly instead of flushing the entire cache', () => {
    // Insert > SEE_CACHE_MAX distinct entries using cheap non-attacked king/pawn FENs
    // with varying halfmove clocks so no full search occurs.
    const startSize = cacheStats().size;
    const needed = Math.max(20, SEE_CACHE_MAX - startSize + 15);
    for (let i = 0; i < needed; i++) {
      see(`4k3/8/8/8/8/8/4P3/4K3 w - - ${i} 1`, 'e2');
    }
    const stats = cacheStats();
    assert.equal(stats.max, 6000);
    assert.equal(stats.size, SEE_CACHE_MAX, 'cache must remain at max capacity via LRU eviction, never flushed to 0');
  });
});

describe('foundation — concurrent variation and continuation cancellation lanes', () => {
  it('background.js isolates variation-cancel from continuation requests', async () => {
    const bgSrc = readFileSync(new URL('../background.js', import.meta.url), 'utf8')
      .replace(/^import .*$/gm, '');
    let listener = null;
    const sentToRuntime = [];
    const sentToTab = [];
    const chrome = {
      offscreen: { hasDocument: async () => true, createDocument: async () => {} },
      runtime: {
        onMessage: { addListener: (fn) => { listener = fn; } },
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
        sendMessage: async (msg) => { sentToRuntime.push(msg); },
      },
      tabs: { sendMessage: async (tabId, msg) => { sentToTab.push({ tabId, msg }); } },
      action: { onClicked: { addListener: () => {} } },
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    };
    runInNewContext(bgSrc, {
      chrome,
      console,
      Map,
      Promise,
      Set,
      Object,
      Date,
      setTimeout,
      clearTimeout,
      ensureSchema: async () => ({ ok: true }),
      maintainStorage: async () => {},
      GAME_CACHE_TTL_MS: 7 * 24 * 3600 * 1000,
    });
    const sender = { tab: { id: 7 } };
    listener({ type: 'variation', continuation: true, id: 'cont-1', fen: 'start' }, sender);
    listener({ type: 'variation', training: true, id: 'training-1', fen: 'start' }, sender);
    listener({ type: 'variation', continuation: false, id: 'var-1', fen: 'start' }, sender);
    await new Promise((r) => setTimeout(r, 20));
    listener({ type: 'variation-cancel', continuation: false, id: 'var-1' }, sender);
    await new Promise((r) => setTimeout(r, 20));

    const stopMsgs = sentToRuntime.filter((m) => m.type === 'variation-stop');
    assert.equal(stopMsgs.length, 1);
    assert.equal(stopMsgs[0].id, 'var-1');
    assert.equal(stopMsgs[0].continuation, false);

    // Continuation completion must still be relayed to tab 7.
    listener({ type: 'variation-done', continuation: true, id: 'cont-1', tabId: 7, lines: [] }, {});
    assert.equal(sentToTab.length, 1);
    assert.equal(sentToTab[0].msg.id, 'cont-1');
    assert.ok(sentToRuntime.some(m => m.id === 'training-1' && m.type === 'variation-run' && m.training));
  });

  it('stopping an offscreen variation leaves the running continuation alive', async () => {
    const src = readFileSync(new URL('../offscreen.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
    const sent = [], live = new Map(), stopped = [];
    let listener;
    class Pool {
      engines = [{ analyse: (fen, { multipv }) => new Promise(resolve => {
        this.multipv = multipv;
        this.resolve = resolve;
        live.set(multipv, { fen, resolve });
      }) }];
      map(items, task) { return Promise.all(items.map((item, index) => task(this.engines[0], item, index))); }
      stopAll() { stopped.push(this.multipv); this.resolve({}); }
      dispose() {}
    }
    runInNewContext(src, {
      Chess, linesToEval, toEval, terminalEval, classify, CLASSES, accuracy,
      EnginePool: Pool, poolSize: () => 1,
      console, fetch: async () => ({ json: async () => ({}) }),
      chrome: { runtime: {
        onMessage: { addListener: fn => { listener = fn; } },
        sendMessage: async msg => { sent.push(msg); },
      } },
    });
    const fen = new Chess().fen();
    const settle = () => new Promise(resolve => setImmediate(resolve));
    listener({ type: 'variation-run', tabId: 7, id: 'var', fen, depth: 17, line: ['e2e4'],
      before: { secondWin: 50 } });
    listener({ type: 'variation-run', tabId: 7, id: 'pv', fen, depth: 17, count: 3, continuation: true });
    await settle();
    assert.deepEqual([...live.keys()].sort(), [2, 3]);
    listener({ type: 'variation-stop', tabId: 7, id: 'var' });
    assert.deepEqual(stopped, [2]);
    live.get(3).resolve({ 1: { type: 'cp', val: 10, pv: ['e2e4'] } });
    await settle();
    assert.deepEqual(sent.map(msg => [msg.type, msg.id, !!msg.continuation]), [['variation-done', 'pv', true]]);
  });
});

describe('foundation — single-writer storage pipeline', () => {
  it('serializes review writes across tabs before relaying completion', async () => {
    const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8')
      .replace(/^import .*$/gm, '');
    let listener, release, begin;
    const gate = new Promise(resolve => { release = resolve; });
    const begun = new Promise(resolve => { begin = resolve; });
    const trace = [];
    const done = [];
    let reportFinished;
    const relayed = new Promise(resolve => { reportFinished = resolve; });
    runInNewContext(source, {
      console, setTimeout, clearTimeout,
      chrome: {
        runtime: {
          onMessage: { addListener: fn => { listener = fn; } },
          onStartup: { addListener() {} }, onInstalled: { addListener() {} },
        },
        action: { onClicked: { addListener() {} } },
        tabs: { sendMessage: async (id, msg) => {
          assert.equal(msg.payload, undefined);
          done.push(id);
          if (done.length === 2) reportFinished();
        } },
      },
      maintainStorage: async () => {},
      ensureSchema: async () => ({ ok: true }),
      buildGameSummary: payload => payload,
      saveGameSummary: async ({ id }) => {
        trace.push(`before:${id}`);
        if (id === '1') { begin(); await gate; }
        trace.push(`after:${id}`);
        return { ok: true };
      },
      saveGameCache: async id => { trace.push(`cache:${id}`); return { ok: true }; },
    });
    for (let i = 1; i <= 2; i++) listener({
      type: 'analysis-done', tabId: i, pgn: 'PGN', payload: { pgn: 'PGN', id: String(i) },
    }, {});
    await begun;
    assert.deepEqual(trace, ['before:1']);
    assert.deepEqual(done, []);
    release();
    await relayed;
    assert.deepEqual(trace, ['before:1', 'after:1', 'cache:1', 'before:2', 'after:2', 'cache:2']);
    assert.deepEqual(done, [1, 2]);
  });
});

describe('foundation — RTL isolation and graceful playback fallback', () => {
  it('content.css enforces LTR bidi isolation on panel, tokens, evals, and board overlay', () => {
    const css = readFileSync(new URL('../content.css', import.meta.url), 'utf8');
    assert.match(css, /#ccr-sum\s*\{[^}]*direction:\s*ltr;[^}]*unicode-bidi:\s*isolate;/s);
    assert.match(css, /#ccr-board-layer\s*\{[^}]*direction:\s*ltr;\s*unicode-bidi:\s*isolate;/s);
    assert.match(css, /\.ccr-tok[\s\S]*?direction:\s*ltr;[\s\S]*?unicode-bidi:\s*isolate;/);
  });

  it('content.js sets dir="ltr" on panel, fixes start-pos eval lookup, and disables playback gracefully', () => {
    const src = readFileSync(new URL('../content.js', import.meta.url), 'utf8');
    assert.match(src, /panel\.setAttribute\('dir', 'ltr'\);/);
    assert.match(src, /state\.evals\?\.\[Math.max\(0, state\.cur - 1\)\]/);
    assert.match(src, /playbackUnavailable = !!caps/);
    assert.match(src, /disabled aria-disabled="true"/);
  });
});
