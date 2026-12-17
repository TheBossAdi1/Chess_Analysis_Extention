// Service worker: owns the offscreen engine document and relays its messages
// back to the tab that requested the analysis.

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
async function toOffscreen(msg, tries = 10) {
  for (let i = 0; i < tries; i++) {
    try {
      await chrome.runtime.sendMessage(msg);
      return true;
    } catch (_) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  console.error('[ccr] offscreen document never answered');
  return false;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg) return;

  // From the content script: kick off an analysis.
  if (msg.type === 'analyze') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return;
    (async () => {
      await ensureOffscreen();
      await toOffscreen({ type: 'analyze-run', tabId, pgn: msg.pgn, depth: msg.depth || 14 });
    })().catch((err) => console.error('[ccr]', err));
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