import { safeGet, safeSet, PERSIST_KEYS } from './storage.js';
import { RETRY_SCHEMA } from './training.js';

export const retryStorageKey = game => `${PERSIST_KEYS.retryProgress}_${encodeURIComponent(game)}`;
const statuses = new Set(['active', 'summary', 'finished']);
const validSession = s => s?.schema === RETRY_SCHEMA && typeof s.game === 'string' &&
  typeof s.id === 'string' && /^[\w-]{1,80}$/.test(s.id) && Array.isArray(s.queue) && s.queue.length &&
  Number.isSafeInteger(s.index) && s.index >= 0 && s.index <= s.queue.length &&
  Number.isSafeInteger(s.revision) && statuses.has(s.status) && s.progress && typeof s.progress === 'object';

export async function readRetries(game, area) {
  const key = retryStorageKey(game);
  const value = (await safeGet(key, area))?.[key];
  return value?.schema === RETRY_SCHEMA && value.sessions && typeof value.sessions === 'object'
    ? Object.values(value.sessions).filter(s => validSession(s) && s.game === game)
    : [];
}

// All writes go through the service worker's single writer. A second tab that
// resumed the same revision cannot silently replace a newer snapshot.
export async function writeRetry(session, area, expectedRevision = session?.revision - 1) {
  if (!validSession(session)) {
    return { ok: false, error: 'invalid-session' };
  }
  const key = retryStorageKey(session.game);
  const data = await safeGet(key, area);
  if (!data) return { ok: false, error: 'read-failed' };
  const stored = data[key];
  if (stored && stored.schema !== RETRY_SCHEMA) return { ok: false, error: 'unsupported-schema' };
  const sessions = { ...stored?.sessions };
  const prev = Object.hasOwn(sessions, session.id) ? sessions[session.id] : null;
  if ((prev?.revision ?? 0) !== expectedRevision || session.revision <= expectedRevision)
    return { ok: false, error: 'changed-in-another-tab' };
  // Training history is durable; do not delete it or evict analysis caches
  // speculatively to make room. On quota failure the UI can continue in memory.
  return safeSet({ [key]: { schema: RETRY_SCHEMA, sessions: { ...sessions, [session.id]: session } } }, area);
}
