import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA_VERSION,
  GAME_CACHE_TTL_MS,
  STORAGE_META_KEY,
  PERSIST_KEYS,
  ENGINE_TAG,
  isQuotaError,
  isGameCacheKey,
  isPersistentKey,
  playedLine,
  stableId,
  legacyStableId,
  canonicalGameKey,
  safeGet,
  safeSet,
  setWithQuotaRecovery,
  loadGameCache,
  saveGameCache,
  buildGameSummary,
  loadHistory,
  saveGameSummary,
  ensureSchema,
  cleanupGameCache,
  maintainStorage,
  loadPersistent,
  savePersistent,
} from '../storage.js';

function memoryStorage(initial = {}, opts = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]));
  let maxItems = opts.maxItems ?? Infinity;
  let forceQuotaError = opts.forceQuotaError ?? false;
  return {
    data,
    setQuota(v) { forceQuotaError = v; },
    setMaxItems(n) { maxItems = n; },
    async get(keys) {
      if (keys == null) return Object.fromEntries([...data.entries()].map(([k, v]) => [k, structuredClone(v)]));
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (data.has(k)) out[k] = structuredClone(data.get(k));
      return out;
    },
    async set(items) {
      if (forceQuotaError) throw new Error('QUOTA_BYTES quota exceeded');
      const nextCount = new Set([...data.keys(), ...Object.keys(items)]).size;
      if (nextCount > maxItems) throw new Error('QUOTA_BYTES quota exceeded');
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) data.delete(k);
    },
  };
}

function sampleAnalysis(overrides = {}) {
  return {
    engine: ENGINE_TAG,
    depth: 17,
    result: '1-0',
    accuracy: { w: 91.24, b: 74.56 },
    marks: [
      { cls: 'book', san: 'e4', color: 'w', uci: 'e2e4', loss: 0, acc: 100, opening: "King's Pawn" },
      { cls: 'blunder', san: 'f6', color: 'b', uci: 'f7f6', loss: 28.4, acc: 25 },
    ],
    evals: [{ win: 52, text: '+0.2' }, { win: 53, text: '+0.3' }, { win: 80, text: '+3.1' }],
    ts: 1700000000000,
    ...overrides,
  };
}

describe('storage — stable game identity', () => {
  it('playedLine and stableId stay identical when variations, comments, or headers are added', () => {
    const base = '[Event "Casual"]\n[White "A"]\n[Result "1-0"]\n\n1. e4 e5 2. Nf3 Nc6 1-0';
    const withVars = '[Event "Analysis"]\n[White "A"]\n[Date "2026.12.19"]\n[Result "1-0"]\n\n1. e4 {strong} e5 (1... c5 2. Nf3 (2. Nc3)) 2. Nf3 Nc6 ; end\n1-0';
    assert.equal(playedLine(base), playedLine(withVars));
    assert.equal(stableId(base), stableId(withVars));
    assert.notEqual(legacyStableId(base), legacyStableId(withVars));
  });

  it('canonicalGameKey prefers numeric Chess.com game IDs', () => {
    assert.equal(canonicalGameKey('123456', '1. e4 e5 1-0'), 'id:123456');
    assert.ok(canonicalGameKey(null, '1. e4 e5 1-0').startsWith('pgn:pgn_'));
  });

  it('distinguishes starting FENs while ignoring SAN annotations and move numbering', () => {
    assert.notEqual(stableId('[FEN "4k3/8/8/8/8/8/3KP3/8 w - - 0 1"]\n1.e4 1-0'),
      stableId('[FEN "4k3/8/8/8/8/8/4PK2/8 w - - 0 1"]\n1.e4 1-0'));
    assert.equal(stableId('1.e4! $1 1...e5 1-0'), stableId('1. e4 e5 1-0'));
  });
});

describe('storage — migration, backward compatibility and retention', () => {
  it('loadGameCache reads new stable keys and falls back to legacy raw-PGN keys', async () => {
    const pgn = '[Result "1-0"]\n\n1. e4 e5 1-0';
    const oldId = legacyStableId(pgn);
    const newId = stableId(pgn);
    const store = memoryStorage({
      ['game_' + oldId]: { id: oldId, pgn, analysis: sampleAnalysis(), ts: Date.now() },
    });
    const hit = await loadGameCache(newId, store, oldId);
    assert.ok(hit);
    assert.equal(hit.engine, ENGINE_TAG);
    assert.equal(hit.marks.length, 2);
  });

  it('ensureSchema migrates pre-v0.11.2 reviews to compact persistent summaries idempotently', async () => {
    const oldTs = Date.now() - GAME_CACHE_TTL_MS - 60_000;
    const pgn = '[White "Alice"]\n[Black "Bob"]\n[Date "2026.12.01"]\n[Result "1-0"]\n\n1. e4 f6 1-0';
    const store = memoryStorage({
      game_999: {
        id: '999',
        url: 'https://www.chess.com/game/live/999',
        pgn,
        bottomColor: 'w',
        moveTimestamps: [10, 20],
        players: { white: { username: 'Alice', rating: 1500 }, black: { username: 'Bob', rating: 1480 } },
        analysis: sampleAnalysis({ ts: oldTs }),
        ts: oldTs,
      },
      // Incompatible older engine cache should not be migrated.
      game_888: { id: '888', pgn, analysis: sampleAnalysis({ engine: 'sf16-old' }), ts: oldTs },
    });

    const first = await ensureSchema(store);
    assert.equal(first.ok, true);
    assert.equal(first.migrated, true);
    assert.equal(first.summariesAdded, 1);
    assert.equal(store.data.get(STORAGE_META_KEY).schemaVersion, SCHEMA_VERSION);

    const history = await loadHistory(store);
    assert.ok(history['id:999']);
    assert.equal(history['id:999'].players.w.name, 'Alice');
    assert.equal(history['id:999'].opening, "King's Pawn");
    assert.equal(history['id:999'].plies, 2);
    assert.equal(history['id:999'].evals, undefined, 'summary must stay compact without full evals');
    assert.equal(history['id:888'], undefined);

    // Re-running migration is a no-op.
    const second = await ensureSchema(store);
    assert.equal(second.migrated, false);
    assert.equal(second.summariesAdded, 0);

    // Seven-day cleanup expires `game_*` caches but preserves ALL persistent data.
    await savePersistent('preferences', { depth: 17 }, store);
    await savePersistent('puzzles', [{ id: 'p1' }], store);
    const { removed } = await cleanupGameCache(store, GAME_CACHE_TTL_MS);
    assert.deepEqual(removed.sort(), ['game_888', 'game_999']);
    assert.ok(store.data.has(STORAGE_META_KEY));
    assert.ok(store.data.has(PERSIST_KEYS.history));
    assert.deepEqual(await loadPersistent('preferences', null, store), { depth: 17 });
    assert.deepEqual(await loadPersistent('puzzles', [], store), [{ id: 'p1' }]);
    assert.ok((await loadHistory(store))['id:999']);
  });

  it('finds a legacy cache across header edits and refuses a cache for another position', async () => {
    const pgn = '[White "A"]\n1. e4 f6 1-0';
    const updated = '[White "B"]\n1.e4 (1.d4) f6 1-0';
    const store = memoryStorage({
      ['game_' + legacyStableId(pgn)]: { pgn, analysis: sampleAnalysis() },
      ['game_' + stableId(updated)]: { pgn: '1. d4 d5 1-0', analysis: sampleAnalysis({ depth: 2 }) },
    });
    const hit = await loadGameCache(stableId(updated), store, legacyStableId(updated), updated);
    assert.equal(hit.depth, 17);
  });

  it('never evicts or expires migration sources if migration fails', async () => {
    const store = memoryStorage({
      game_42: { id: '42', pgn: '[Result "1-0"]\n1. e4 f6 1-0', analysis: sampleAnalysis(), ts: 1 },
    }, { forceQuotaError: true });
    assert.deepEqual(await maintainStorage(store), { removed: [] });
    assert.ok(store.data.has('game_42'));
    assert.equal(store.data.has(STORAGE_META_KEY), false);
    store.setQuota(false);
    assert.deepEqual(await maintainStorage(store), { removed: ['game_42'] });
    assert.ok((await loadHistory(store))['id:42']);
  });

  it('cannot overwrite history when its read fails', async () => {
    const store = memoryStorage({ [PERSIST_KEYS.history]: { established: { key: 'established' } } });
    store.get = async () => { throw Error('unavailable'); };
    const result = await saveGameSummary({ key: 'new' }, store);
    assert.equal(result.ok, false);
    assert.deepEqual(store.data.get(PERSIST_KEYS.history), { established: { key: 'established' } });
  });

  it('saveGameSummary deduplicates updates for the same canonical game identity', async () => {
    const store = memoryStorage();
    const payload = { id: '42', pgn: '[Result "1-0"]\n\n1. e4 e5 1-0', bottomColor: 'w' };
    const s1 = buildGameSummary(payload, sampleAnalysis({ ts: 1000 }));
    const s2 = buildGameSummary(payload, sampleAnalysis({ ts: 2000, depth: 20 }));
    await saveGameSummary(s1, store);
    await saveGameSummary(s2, store);
    const history = await loadHistory(store);
    assert.equal(Object.keys(history).length, 1);
    assert.equal(history['id:42'].depth, 20);
    assert.equal(history['id:42'].reviewedAt, 2000);
  });
});

describe('storage — quota handling and safe eviction', () => {
  it('evicts oldest ephemeral game_* entries on quota error without deleting persistent keys', async () => {
    const store = memoryStorage({
      [STORAGE_META_KEY]: { schemaVersion: SCHEMA_VERSION },
      [PERSIST_KEYS.history]: { 'id:1': { key: 'id:1' } },
      game_old1: { ts: 100 },
      game_old2: { ts: 200 },
      game_old3: { ts: 300 },
      game_old4: { ts: 400 },
      game_old5: { ts: 500 },
    }, { maxItems: 7 });

    const res = await saveGameCache('new1', { id: 'new1', analysis: sampleAnalysis() }, store);
    assert.equal(res.ok, true);
    assert.equal(res.evicted, 1);
    assert.ok(store.data.has('game_old2'));
    assert.ok(store.data.has('game_new1'));
    assert.ok(store.data.has(STORAGE_META_KEY));
    assert.ok(store.data.has(PERSIST_KEYS.history));
    assert.ok(!store.data.has('game_old1'));
  });

  it('returns structured failure instead of throwing when quota cannot be freed', async () => {
    const store = memoryStorage({}, { forceQuotaError: true });
    const res = await setWithQuotaRecovery({ game_x: { ts: 1 } }, store);
    assert.equal(res.ok, false);
    assert.equal(res.quota, true);
    assert.equal(isQuotaError(res.error), true);
  });

  it('does not evict caches on per-item quota errors', async () => {
    const store = memoryStorage({ game_42: { ts: 1 } });
    store.set = async () => { throw Error('kQuotaBytesPerItem quota exceeded'); };
    assert.equal((await saveGameCache('43', {}, store)).ok, false);
    assert.ok(store.data.has('game_42'));
  });

  it('key classifiers and safe wrappers never reject', async () => {
    assert.equal(isGameCacheKey('game_123'), true);
    assert.equal(isGameCacheKey(PERSIST_KEYS.history), false);
    assert.equal(isPersistentKey(STORAGE_META_KEY), true);
    assert.equal(isPersistentKey(PERSIST_KEYS.repertoire), true);
    assert.equal(isPersistentKey('game_123'), false);
    assert.equal(await safeGet(null, null), null);
    assert.equal((await safeSet({ a: 1 }, null)).ok, false);
  });
});
