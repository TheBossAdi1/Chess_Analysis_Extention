// Versioned storage architecture separating ephemeral full-game engine caches
// (`game_*`, purged after 7 days) from persistent compact learning/user data
// (`adinalysis_meta` and `adinalysis_persist_*`, never purged by cache cleanup).
//
// Zero external dependencies and injectable storage area so every operation
// (including migration and quota eviction) is directly testable in Node.js.

export const SCHEMA_VERSION = 1;
export const GAME_CACHE_PREFIX = 'game_';
export const GAME_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
export const ENGINE_TAG = 'sf17-wintr5';
export const STORAGE_META_KEY = 'adinalysis_meta';

export const PERSIST_KEYS = Object.freeze({
  history: 'adinalysis_persist_history',
  stats: 'adinalysis_persist_stats',
  retryProgress: 'adinalysis_persist_retry',
  puzzles: 'adinalysis_persist_puzzles',
  repertoire: 'adinalysis_persist_repertoire',
  preferences: 'adinalysis_persist_prefs',
});

/**
 * @typedef {Object} StorageResult
 * @property {boolean} ok
 * @property {boolean} [quota]
 * @property {number} [evicted]
 * @property {string} [error]
 */

/**
 * @typedef {Object} PlayerSummary
 * @property {string} name
 * @property {number|null} rating
 */

/**
 * @typedef {Object} GameSummary
 * @property {string} key          Canonical identity ('id:<digits>' or 'pgn:<hash>')
 * @property {string} id           Storage id used for the ephemeral cache record
 * @property {string} url
 * @property {string} result       '1-0' | '0-1' | '1/2-1/2' | '*'
 * @property {string|null} opening
 * @property {number} plies
 * @property {number} depth
 * @property {string} engine
 * @property {'w'|'b'} bottomColor
 * @property {{ w: PlayerSummary, b: PlayerSummary }} players
 * @property {{ w: number|null, b: number|null }} accuracy
 * @property {{ w: Record<string, number>, b: Record<string, number> }} counts
 * @property {{ w: number|null, b: number|null }} avgLoss
 * @property {boolean} hasClocks
 * @property {number|null} playedAt
 * @property {number} reviewedAt
 */

/**
 * @typedef {Object} CachedAnalysis
 * @property {Array<Object>} marks
 * @property {Array<Object>} evals
 * @property {{ w: number|null, b: number|null }} [accuracy]
 * @property {string} [result]
 * @property {number} [depth]
 * @property {string} engine
 * @property {number} [ts]
 */

/**
 * @typedef {Object} StorageAreaLike
 * @property {(keys?: string|string[]|null) => Promise<Record<string, any>>} get
 * @property {(items: Record<string, any>) => Promise<void>} set
 * @property {(keys: string|string[]) => Promise<void>} remove
 */

/**
 * Return the active extension storage area or null when unavailable.
 * @param {StorageAreaLike|null|undefined} area
 * @returns {StorageAreaLike|null}
 */
function resolveArea(area) {
  if (area) return area;
  try {
    return globalThis.chrome?.storage?.local || null;
  } catch (_) {
    return null;
  }
}

/**
 * Check whether an error message represents a storage quota exhaustion.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isQuotaError(err) {
  const text = String((err && err.message) || err || '');
  return /quota|kQuotaBytes|QUOTA_BYTES|storage full/i.test(text);
}

/**
 * Return true for ephemeral full-game cache keys that may be evicted or expired.
 * @param {string} key
 * @returns {boolean}
 */
export function isGameCacheKey(key) {
  return typeof key === 'string' && key.startsWith(GAME_CACHE_PREFIX);
}

/**
 * Return true for persistent metadata/learning keys that cleanup must never remove.
 * @param {string} key
 * @returns {boolean}
 */
export function isPersistentKey(key) {
  return key === STORAGE_META_KEY ||
    (typeof key === 'string' && key.startsWith('adinalysis_persist_'));
}

/* ----------------------------------------------------------- identity --- */

/**
 * Extract the mainline moves from a PGN, stripping headers, comments, and
 * recursive variation branches so /analysis PGNs remain stable when explored.
 * @param {string} pgn
 * @returns {string}
 */
export function playedLine(pgn) {
  const text = String(pgn || '')
    .replace(/^\s*\[[^\]]*\]\s*$/gm, ' ')
    .replace(/\{[^}]*\}|;[^\n]*/g, ' ');
  let depth = 0;
  let main = '';
  for (const char of text) {
    if (char === '(') depth++;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (!depth) main += char;
  }
  return main.replace(/\$\d+|[!?]+|\b\d+\.(?:\.\.)?/g, ' ')
    .replace(/0-0(?:-0)?/g, token => token.replaceAll('0', 'O'))
    .replace(/\s+/g, ' ').trim();
}

/** Starting position and played moves, independent of display-only PGN metadata. */
export function analysisIdentity(pgn) {
  const fen = String(pgn || '').match(/^\s*\[FEN\s+"([^"]+)"\]/m)?.[1]?.trim().replace(/\s+/g, ' ') || '';
  return `${fen}\n${playedLine(pgn)}`;
}

function djb2(str) {
  let h = 5381;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return 'pgn_' + h.toString(36);
}

/**
 * Stable cache ID derived from the played mainline (ignoring variations and
 * volatile PGN headers/comments).
 * @param {string} pgn
 * @returns {string}
 */
export function stableId(pgn) {
  // Keep the 32-bit legacy hash for lookup only. A wider non-cryptographic
  // hash reduces collisions when retaining years of local game summaries.
  let hash = 0xcbf29ce484222325n;
  const identity = analysisIdentity(pgn);
  for (let i = 0; i < identity.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(identity.charCodeAt(i))) * 0x100000001b3n);
  }
  return 'pgn_' + hash.toString(36);
}

/**
 * Pre-v0.11.2 cache ID hashing the full raw PGN string. Retained for backward
 * compatibility when loading older /analysis caches.
 * @param {string} pgn
 * @returns {string}
 */
export function legacyStableId(pgn) {
  return djb2(String(pgn || ''));
}

/**
 * Canonical game identity used across caches and persistent history.
 * Prefers numeric Chess.com game ID when present.
 * @param {string|null|undefined} numericId
 * @param {string} pgn
 * @returns {string}
 */
export function canonicalGameKey(numericId, pgn) {
  if (numericId && /^\d+$/.test(String(numericId))) return 'id:' + numericId;
  return 'pgn:' + stableId(pgn);
}

/* ----------------------------------------------------- safe primitives --- */

/**
 * Safe wrapper around `storage.get` that never throws an unhandled rejection.
 * @param {string|string[]|null} keys
 * @param {StorageAreaLike} [area]
 * @returns {Promise<Record<string, any>|null>}
 */
export async function safeGet(keys, area) {
  const store = resolveArea(area);
  if (!store) return null;
  try {
    return (await store.get(keys)) || {};
  } catch (err) {
    return null;
  }
}

/**
 * Safe wrapper around `storage.set` returning a structured result object.
 * @param {Record<string, any>} items
 * @param {StorageAreaLike} [area]
 * @returns {Promise<StorageResult>}
 */
export async function safeSet(items, area) {
  const store = resolveArea(area);
  if (!store) return { ok: false, error: 'storage-unavailable' };
  try {
    await store.set(items);
    return { ok: true };
  } catch (err) {
    return { ok: false, quota: isQuotaError(err), error: String((err && err.message) || err) };
  }
}

/**
 * Evict the oldest ephemeral `game_*` cache entries to free space. Never
 * removes `adinalysis_meta` or any `adinalysis_persist_*` record.
 * @param {number} count
 * @param {Set<string>} [exclude]
 * @param {StorageAreaLike} [area]
 * @returns {Promise<number>}
 */
export async function evictOldestGameCaches(count, exclude = new Set(), area) {
  const store = resolveArea(area);
  if (!store || count <= 0) return 0;
  try {
    const all = (await store.get(null)) || {};
    const candidates = Object.keys(all)
      .filter((k) => isGameCacheKey(k) && !exclude.has(k))
      .map((k) => ({ key: k, ts: Number(all[k]?.ts) || 0 }))
      .sort((a, b) => a.ts - b.ts);
    const toRemove = candidates.slice(0, count).map((c) => c.key);
    if (!toRemove.length) return 0;
    await store.remove(toRemove);
    return toRemove.length;
  } catch (_) {
    return 0;
  }
}

/**
 * Write items while recovering from quota errors by evicting oldest ephemeral
 * `game_*` cache entries in increasing batches. Never deletes persistent data.
 * @param {Record<string, any>} items
 * @param {StorageAreaLike} [area]
 * @param {{ excludeKeys?: Iterable<string>, maxRounds?: number }} [opts]
 * @returns {Promise<StorageResult>}
 */
export async function setWithQuotaRecovery(items, area, opts = {}) {
  const first = await safeSet(items, area);
  if (first.ok || !first.quota) return first;
  // An item-specific failure cannot be fixed by deleting unrelated records.
  if (/per.?item/i.test(first.error || '')) return first;
  const exclude = new Set([...Object.keys(items), ...(opts.excludeKeys || [])]);
  const maxRounds = opts.maxRounds ?? 3;
  let totalEvicted = 0;
  let batch = 1;
  for (let round = 0; round < maxRounds; round++) {
    const removed = await evictOldestGameCaches(batch, exclude, area);
    if (!removed) break;
    totalEvicted += removed;
    const retry = await safeSet(items, area);
    if (retry.ok) return { ok: true, evicted: totalEvicted };
    if (!retry.quota) return { ...retry, evicted: totalEvicted };
    batch *= 2;
  }
  return { ...first, evicted: totalEvicted };
}

/* ----------------------------------------------------- game cache API --- */

/**
 * Validate whether a cached analysis object matches the current grading format.
 * Preserves compatibility with v0.11.0/v0.11.1 packs lacking `lines`/`contLines`.
 * @param {any} a
 * @returns {a is CachedAnalysis}
 */
export function isCompatibleAnalysis(a) {
  return !!(a && a.engine === ENGINE_TAG &&
    Array.isArray(a.marks) && a.marks.length > 0 &&
    a.marks.every(m => m && (typeof m.uci === 'string' || typeof m.san === 'string')) &&
    Array.isArray(a.evals) && a.evals.length === a.marks.length + 1 && a.evals.every(Boolean));
}

/**
 * Load a cached analysis by game id, optionally falling back to a legacy
 * /analysis cache key computed from the raw PGN.
 * @param {string} id
 * @param {StorageAreaLike} [area]
 * @param {string|null} [fallbackId]
 * @returns {Promise<CachedAnalysis|null>}
 */
export async function loadGameCache(id, area, fallbackId = null, pgn = null) {
  const keys = [GAME_CACHE_PREFIX + id];
  if (fallbackId && fallbackId !== id) keys.push(GAME_CACHE_PREFIX + fallbackId);
  const store = await safeGet(keys, area);
  if (!store) return null;
  const identity = pgn == null ? null : analysisIdentity(pgn);
  const matches = record => isCompatibleAnalysis(record?.analysis) &&
    (identity == null || (typeof record.pgn === 'string' && analysisIdentity(record.pgn) === identity));
  for (const key of keys) {
    if (matches(store[key])) return store[key].analysis;
  }
  // An older raw-PGN key may have been written before display tags or
  // variations changed. Only scan on an /analysis miss, not on normal reads.
  if (fallbackId && identity != null) {
    const all = await safeGet(null, area);
    for (const [key, record] of Object.entries(all || {})) {
      if (key.startsWith('game_pgn_') && matches(record)) return record.analysis;
    }
  }
  return null;
}

/**
 * Save a game record + optional analysis in the ephemeral `game_*` cache with
 * quota-recovery eviction of older ephemeral entries.
 * @param {string} id
 * @param {Record<string, any>} record
 * @param {StorageAreaLike} [area]
 * @returns {Promise<StorageResult>}
 */
export async function saveGameCache(id, record, area) {
  const key = GAME_CACHE_PREFIX + id;
  return setWithQuotaRecovery({ [key]: { ...record, ts: Date.now() } }, area, {
    excludeKeys: [key],
  });
}

/* -------------------------------------------------- persistent history --- */

function parsePgnDate(pgn) {
  const m = String(pgn || '').match(/^\[Date "(\d{4})\.(\d{2})\.(\d{2})"\]/m);
  if (!m) return null;
  const ts = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ts) ? ts : null;
}

function playerInfo(payload, color) {
  const p = payload?.players || {};
  let raw = {};
  if (p.white || p.black) raw = (color === 'w' ? p.white : p.black) || {};
  else {
    const b = p.bottom || {};
    const t = p.top || {};
    const cb = b.color && String(b.color)[0].toLowerCase();
    const ct = t.color && String(t.color)[0].toLowerCase();
    if (cb === color) raw = b;
    else if (ct === color) raw = t;
    else raw = color === (payload?.bottomColor === 'b' ? 'b' : 'w') ? b : t;
  }
  const side = color === 'w' ? 'White' : 'Black';
  const header = payload?.pgn?.match(new RegExp(`^\\[${side} "([^"]+)"\\]`, 'm'));
  const rating = raw.rating ?? raw.score;
  return {
    name: raw.username || raw.name || header?.[1] || side,
    rating: typeof rating === 'number' && Number.isFinite(rating) ? rating : null,
  };
}

function computeSideStats(marks, color) {
  const counts = {};
  let lossSum = 0;
  let count = 0;
  for (const m of marks) {
    if (!m || m.color !== color) continue;
    counts[m.cls] = (counts[m.cls] || 0) + 1;
    lossSum += Math.max(0, Math.min(100, Number(m.loss) || 0));
    count++;
  }
  return {
    counts,
    avgLoss: count ? Math.round((lossSum / count) * 100) / 100 : null,
  };
}

/**
 * Build a compact, persistent GameSummary without full evals or PV lines.
 * Safe to retain long-term without bloating `chrome.storage.local`.
 * @param {Record<string, any>} payload
 * @param {CachedAnalysis} analysis
 * @returns {GameSummary|null}
 */
export function buildGameSummary(payload, analysis) {
  if (!payload || !isCompatibleAnalysis(analysis)) return null;
  const pgn = String(payload.pgn || '');
  const numericId = payload.id && /^\d+$/.test(String(payload.id)) ? String(payload.id) : null;
  const key = canonicalGameKey(numericId, pgn);
  let opening = null;
  for (const m of analysis.marks) {
    if (m && m.opening) opening = m.opening;
  }
  const wStats = computeSideStats(analysis.marks, 'w');
  const bStats = computeSideStats(analysis.marks, 'b');
  const result = analysis.result ||
    (pgn.match(/\[Result "([^"]*)"\]/) || [])[1] || '*';
  const roundAcc = (v) => (typeof v === 'number' && Number.isFinite(v)
    ? Math.round(v * 10) / 10 : null);
  return {
    key,
    id: String(payload.id || (numericId || stableId(pgn))),
    url: typeof payload.url === 'string' ? payload.url : '',
    result,
    opening,
    plies: analysis.marks.length,
    depth: Number(analysis.depth) || 17,
    engine: analysis.engine || ENGINE_TAG,
    bottomColor: payload.bottomColor === 'b' ? 'b' : 'w',
    players: {
      w: playerInfo(payload, 'w'),
      b: playerInfo(payload, 'b'),
    },
    accuracy: {
      w: roundAcc(analysis.accuracy?.w),
      b: roundAcc(analysis.accuracy?.b),
    },
    counts: { w: wStats.counts, b: bStats.counts },
    avgLoss: { w: wStats.avgLoss, b: bStats.avgLoss },
    hasClocks: Array.isArray(payload.moveTimestamps) && payload.moveTimestamps.length > 0,
    playedAt: parsePgnDate(pgn),
    reviewedAt: Number(analysis.ts) || Date.now(),
  };
}

/**
 * Load the persistent history map (`{ [canonicalKey]: GameSummary }`).
 * @param {StorageAreaLike} [area]
 * @returns {Promise<Record<string, GameSummary>>}
 */
export async function loadHistory(area) {
  const store = await safeGet(PERSIST_KEYS.history, area);
  const raw = store?.[PERSIST_KEYS.history];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/**
 * Insert or update a compact GameSummary in persistent history, deduplicating
 * by `summary.key`. Persistent summaries are never removed for quota recovery.
 * @param {GameSummary} summary
 * @param {StorageAreaLike} [area]
 * @returns {Promise<StorageResult>}
 */
export async function saveGameSummary(summary, area) {
  if (!summary || !summary.key) return { ok: false, error: 'invalid-summary' };
  const stored = await safeGet(PERSIST_KEYS.history, area);
  if (!stored) return { ok: false, error: 'history-read-failed' };
  const raw = stored[PERSIST_KEYS.history];
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
    return { ok: false, error: 'invalid-history' };
  }
  const history = { ...raw };
  const prev = history[summary.key];
  history[summary.key] = prev
    ? Number(prev.reviewedAt) > Number(summary.reviewedAt) ? prev : {
        ...prev,
        ...summary,
        opening: summary.opening || prev.opening || null,
      }
    : summary;
  return setWithQuotaRecovery({ [PERSIST_KEYS.history]: history }, area, {
    excludeKeys: [PERSIST_KEYS.history],
  });
}

/* ------------------------------------------------- migration & cleanup --- */

/**
 * Ensure the versioned persistent storage schema exists. Migrates any existing
 * `game_*` records with compatible analysis into compact persistent summaries
 * idempotently without deleting or rewriting the original cache entries.
 * @param {StorageAreaLike} [area]
 * @returns {Promise<{ migrated: boolean, summariesAdded: number, ok: boolean }>}
 */
export async function ensureSchema(area) {
  const store = resolveArea(area);
  if (!store) return { migrated: false, summariesAdded: 0, ok: false };
  const version = await safeGet(STORAGE_META_KEY, store);
  if (!version) return { migrated: false, summariesAdded: 0, ok: false };
  const schema = version[STORAGE_META_KEY]?.schemaVersion;
  if (schema >= SCHEMA_VERSION) {
    return { migrated: false, summariesAdded: 0, ok: schema === SCHEMA_VERSION };
  }
  const all = await safeGet(null, store);
  if (!all) return { migrated: false, summariesAdded: 0, ok: false };
  const meta = all[STORAGE_META_KEY];
  if (meta && meta.schemaVersion >= SCHEMA_VERSION) {
    return { migrated: false, summariesAdded: 0, ok: meta.schemaVersion === SCHEMA_VERSION };
  }
  const existingHistory = all[PERSIST_KEYS.history];
  const history = existingHistory && typeof existingHistory === 'object' && !Array.isArray(existingHistory)
    ? { ...existingHistory }
    : {};
  let added = 0;
  for (const [key, value] of Object.entries(all)) {
    if (!isGameCacheKey(key) || !value || !isCompatibleAnalysis(value.analysis)) continue;
    const summary = buildGameSummary(value, value.analysis);
    if (summary && !history[summary.key]) {
      history[summary.key] = summary;
      added++;
    }
  }
  const patch = {
    [STORAGE_META_KEY]: {
      schemaVersion: SCHEMA_VERSION,
      migratedAt: Date.now(),
    },
    [PERSIST_KEYS.history]: history,
  };
  // Never evict migration sources to make room for an uncommitted migration.
  const write = await safeSet(patch, store);
  return { migrated: write.ok, summariesAdded: write.ok ? added : 0, ok: write.ok };
}

/**
 * Remove expired ephemeral `game_*` cache entries strictly older than `ttlMs`.
 * Persistent metadata and learning data (`adinalysis_meta`, `adinalysis_persist_*`)
 * are never touched.
 * @param {StorageAreaLike} [area]
 * @param {number} [ttlMs]
 * @param {number} [now]
 * @returns {Promise<{ removed: string[] }>}
 */
export async function cleanupGameCache(area, ttlMs = GAME_CACHE_TTL_MS, now = Date.now()) {
  const store = resolveArea(area);
  if (!store) return { removed: [] };
  const all = await safeGet(null, store);
  if (!all) return { removed: [] };
  const stale = Object.keys(all).filter(
    (k) => isGameCacheKey(k) && (!all[k]?.ts || now - Number(all[k].ts) > ttlMs)
  );
  if (stale.length) {
    try {
      await store.remove(stale);
    } catch (_) {
      return { removed: [] };
    }
  }
  return { removed: stale };
}

/** Expire old caches only after their lasting summaries have been committed. */
export async function maintainStorage(area) {
  const migration = await ensureSchema(area);
  return migration.ok ? cleanupGameCache(area) : { removed: [] };
}

/**
 * Read a persistent namespace record (`preferences`, `stats`, etc.) with a safe
 * default fallback. Future features build on this helper without touching `game_*`.
 * @param {keyof typeof PERSIST_KEYS} slot
 * @param {any} fallback
 * @param {StorageAreaLike} [area]
 * @returns {Promise<any>}
 */
export async function loadPersistent(slot, fallback = null, area) {
  const key = PERSIST_KEYS[slot];
  if (!key) return fallback;
  const store = await safeGet(key, area);
  return store && key in store ? store[key] : fallback;
}

/**
 * Write a persistent namespace record with quota recovery that only evicts
 * ephemeral `game_*` caches.
 * @param {keyof typeof PERSIST_KEYS} slot
 * @param {any} value
 * @param {StorageAreaLike} [area]
 * @returns {Promise<StorageResult>}
 */
export async function savePersistent(slot, value, area) {
  const key = PERSIST_KEYS[slot];
  if (!key) return { ok: false, error: 'unknown-slot' };
  return setWithQuotaRecovery({ [key]: value }, area, { excludeKeys: [key] });
}
