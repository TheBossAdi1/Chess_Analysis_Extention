// Service worker: owns the offscreen engine document and relays its messages
// back to the tab that requested the analysis.
import { ensureSchema, maintainStorage, buildGameSummary, saveGameSummary, saveGameCache } from './storage.js';
import { writeRetry } from './training-storage.js';

let creating = null;

async function ensureOffscreen() {
  try {
    if (await chrome.offscreen.hasDocument()) return;
  } catch (_) { /* older builds without hasDocument */ }

  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS'],
        justification: 'Run the Stockfish engine for the on-page game review',
      })
      .catch((err) => {
        // "Only a single offscreen document may be created" means it exists.
        if (!/single offscreen/i.test(String(err && err.message))) throw err;
      })
      .finally(() => { creating = null; });
  }
  await creating;
}

// The offscreen document registers its listener during load; createDocument can
// resolve a tick before that, so retry instead of losing the first request.
async function toOffscreen(msg, tries = 10, stillNeeded = () => true) {
  for (let i = 0; i < tries; i++) {
    if (!stillNeeded()) return false;
    try {
      await chrome.runtime.sendMessage(msg);
      return true;
    } catch (_) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  console.error('[AdiNalysis] offscreen document never answered');
  return false;
}

// Separate cancellation tracking per tab so variation searches and on-demand
// continuation searches never cancel each other while starting or running.
const latestVariation = new Map();
const latestContinuation = new Map();
const latestTraining = new Map();
const laneFor = (msg) => msg.training ? latestTraining : msg.continuation ? latestContinuation : latestVariation;

// Single writer across tabs: serialize migration, expiry, quota eviction and
// the history read/modify/write so concurrent reviews cannot lose summaries.
let storageTail = Promise.resolve();
function storageJob(job) {
  const task = storageTail.then(job);
  storageTail = task.catch(() => {});
  return task;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg) return;

  if (msg.type === 'retry-save' && sender.tab) {
    const reply = result => chrome.tabs.sendMessage(sender.tab.id, {
      type: 'retry-saved', id: msg.id, result,
    }, { frameId: sender.frameId ?? 0 }).catch(() => {});
    storageJob(() => writeRetry(msg.session, undefined, msg.expectedRevision))
      .then(reply, () => reply({ ok: false, error: 'storage-unavailable' }));
    return;
  }
  if (msg.type === 'variation' || msg.type === 'variation-cancel') {
    const tabId = sender.tab?.id;
    if (tabId == null) return;
    const lane = laneFor(msg);
    if (msg.type === 'variation-cancel') {
      if (lane.get(tabId) === msg.id) lane.delete(tabId);
      chrome.runtime.sendMessage({
        type: 'variation-stop',
        tabId,
        id: msg.id,
        continuation: !!msg.continuation,
        training: !!msg.training,
      }).catch(() => {});
      return;
    }
    lane.set(tabId, msg.id);
    (async () => {
      await ensureOffscreen();
      if (lane.get(tabId) !== msg.id) return;
      const sent = await toOffscreen(
        { ...msg, type: 'variation-run', tabId, continuation: !!msg.continuation },
        10,
        () => lane.get(tabId) === msg.id
      );
      if (!sent) throw new Error('Stockfish unavailable');
    })().catch(() => {
      if (lane.get(tabId) !== msg.id) return;
      lane.delete(tabId);
      chrome.tabs.sendMessage(tabId, {
        type: 'variation-error',
        id: msg.id,
        continuation: !!msg.continuation,
        training: !!msg.training,
      }).catch(() => {});
    });
    return;
  }
  if (msg.type === 'variation-done' || msg.type === 'variation-error') {
    if (sender.tab || msg.tabId == null) return;
    const lane = laneFor(msg);
    if (lane.get(msg.tabId) === msg.id) lane.delete(msg.tabId);
    chrome.tabs.sendMessage(msg.tabId, msg).catch(() => {});
    return;
  }

  // From the content script: kick off an analysis.
  if (msg.type === 'analyze') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return;
    (async () => {
      await ensureOffscreen();
      await toOffscreen({ type: 'analyze-run', tabId, pgn: msg.pgn, depth: msg.depth || 17, payload: msg.payload });
    })().catch((err) => console.error('[AdiNalysis]', err));
    return;
  }

  // From the content script: the user switched games — stop the engine
  // work for the old one instead of letting it run to completion.
  if (msg.type === 'analyze-cancel') {
    (async () => {
      try {
        if (chrome.offscreen.hasDocument && !(await chrome.offscreen.hasDocument())) return;
      } catch (_) { /* hasDocument unavailable: try the send anyway */ }
      await toOffscreen({ type: 'analyze-cancel', pgn: msg.pgn }, 2);
    })().catch(() => {});
    return;
  }

  // From the offscreen document: relay to the tab.
  if (msg.type === 'analysis-progress' || msg.type === 'analysis-done' || msg.type === 'analysis-error') {
    if (sender.tab || msg.tabId == null) return;
    const { payload, ...report } = msg;
    const relay = () => chrome.tabs.sendMessage(report.tabId, report).catch(() => {});
    if (msg.type !== 'analysis-done' || !payload?.id || payload.pgn !== msg.pgn) {
      relay();
      return;
    }
    storageJob(async () => {
      if (!(await ensureSchema()).ok) throw Error('schema migration pending');
      const { marks, evals, accuracy, result, depth, engine } = msg;
      const analysis = { marks, evals, accuracy, result, depth, engine, ts: Date.now() };
      const summary = buildGameSummary(payload, analysis);
      if (!summary) throw Error('invalid review');
      // Prioritize the small durable record over the replaceable engine cache.
      const saved = await saveGameSummary(summary);
      // If history cannot grow for any reason, leave the review usable in
      // memory without evicting other games for a non-durable write.
      if (!saved.ok) throw Error(saved.error);
      const cached = await saveGameCache(payload.id, { ...payload, analysis });
      if (!cached.ok) throw Error(cached.error);
    }).catch(err => console.warn('[AdiNalysis] review storage unavailable', err)).then(relay);
    return;
  }

});

// Toolbar icon: bring the on-page report into view. Everything lives in the
// chess.com tab, so there is nothing to open.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: 'focus-panel' }).catch(() => {});
});

// Migrate pre-v0.11.2 caches to persistent compact summaries first, then drop
// ephemeral `game_*` caches older than a week without touching persistent data.
function cleanup() {
  storageJob(() => maintainStorage()).catch(err => console.warn('[AdiNalysis] storage cleanup failed', err));
}

chrome.runtime.onStartup.addListener(cleanup);
chrome.runtime.onInstalled.addListener(cleanup);
cleanup();
