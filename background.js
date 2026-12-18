// Service worker: owns the offscreen engine document and relays its messages
// back to the tab that requested the analysis.
const WEEK = 7 * 24 * 3600 * 1000;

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

// A newer cursor can arrive while the offscreen document is starting.
const latest = new Map();
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg) return;

  if (msg.type === 'variation' || msg.type === 'variation-cancel') {
    const tabId = sender.tab?.id;
    if (tabId == null) return;
    if (msg.type === 'variation-cancel') {
      if (latest.get(tabId) === msg.id) latest.delete(tabId);
      chrome.runtime.sendMessage({ type: 'variation-stop', tabId, id: msg.id }).catch(() => {});
      return;
    }
    latest.set(tabId, msg.id);
    (async () => {
      await ensureOffscreen();
      if (latest.get(tabId) !== msg.id) return;
      const sent = await toOffscreen({ ...msg, type: 'variation-run', tabId }, 10,
        () => latest.get(tabId) === msg.id);
      if (!sent) throw new Error('Stockfish unavailable');
    })().catch(() => {
      if (latest.get(tabId) !== msg.id) return;
      latest.delete(tabId);
      chrome.tabs.sendMessage(tabId, { type: 'variation-error', id: msg.id,
        continuation: msg.continuation }).catch(() => {});
    });
    return;
  }
  if (msg.type === 'variation-done' || msg.type === 'variation-error') {
    if (sender.tab || msg.tabId == null) return;
    if (latest.get(msg.tabId) === msg.id) latest.delete(msg.tabId);
    chrome.tabs.sendMessage(msg.tabId, msg).catch(() => {});
    return;
  }

  // From the content script: kick off an analysis.
  if (msg.type === 'analyze') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return;
    (async () => {
      await ensureOffscreen();
      await toOffscreen({ type: 'analyze-run', tabId, pgn: msg.pgn, depth: msg.depth || 17 });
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
    if (msg.tabId == null) return;
    chrome.tabs.sendMessage(msg.tabId, msg).catch(() => {});
    return;
  }

});

// Toolbar icon: bring the on-page report into view. Everything lives in the
// chess.com tab, so there is nothing to open.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: 'focus-panel' }).catch(() => {});
});

// Drop games older than a week so storage doesn't grow forever.
async function cleanup() {
  const all = await chrome.storage.local.get(null);
  const stale = Object.keys(all).filter(
    (k) => k.startsWith('game_') && (!all[k].ts || Date.now() - all[k].ts > WEEK)
  );
  if (stale.length) await chrome.storage.local.remove(stale);
}

chrome.runtime.onStartup.addListener(cleanup);
chrome.runtime.onInstalled.addListener(cleanup);
cleanup();
