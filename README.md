> **Archive · v0.8.5** — Reconstructed from ccr-history/v0.8.5. This is an archive snapshot, not an original release. The README is from v0.1.0. The current source follows in the next commit. The content script is unchanged from the preceding snapshot. Use [main](https://github.com/TheBossAdi1/Chess_Analysis_Extention/tree/main) for installation.

# Chess Clock Review — v0.1.0

**End-to-end local analysis: game detection, UCI Stockfish in offscreen document, eval dump tool**

This is the first working version. The pipeline runs completely: content script finds the finished game on chess.com, sends the PGN to Stockfish running in an offscreen document (chess.com's CSP forbids WASM in the page), and the evals come back. There is no on-page UI yet — the report is a table dumped to the console.

---

## File Manifest

```
v0.1.0/
├── manifest.json          # MV3 manifest (version 0.1.0)
├── content.js             # Content script: game discovery → PGN → offscreen → console dump
├── background.js          # Service worker: owns offscreen doc, relays messages
├── offscreen.js           # Offscreen document: runs Stockfish, returns evals
├── engine.js              # UCI wrapper + EnginePool for Stockfish WASM
├── page.js                # Main-world bridge: hands board PGN to content script
├── offscreen.html         # Tiny host page for the offscreen engine worker
├── .gitignore             # Editor/OS cruft patterns
├── LICENSE                # GPL-3.0 full text (Stockfish is GPL)
├── engine/
│   ├── LICENSE-stockfish.txt    # Stockfish GPL license
│   ├── stockfish-17-lite-single.js  # Stockfish 17 WASM loader (single-threaded)
│   └── stockfish-17-lite-single.wasm  # Stockfish 17 WASM binary (~7 MB)
└── lib/
    ├── chess.js                # PGN/FEN parsing, move generation (BSD-3-Clause)
    └── LICENSE-chess.js.txt    # chess.js BSD license
```

---

## File Details

### `manifest.json`
MV3 manifest. Declares:
- `manifest_version: 3`
- `name: "Chess Clock Review"`
- `version: "0.1.0"`
- Permissions: `storage`, `offscreen`
- Background: service worker (`background.js`, type: module)
- Content scripts:
  - `content.js` (isolated world, document_idle, matches `https://www.chess.com/*`)
  - `page.js` (MAIN world, document_idle, matches `https://www.chess.com/*`) — needed to read the board PGN from chess.com's web component
- CSP: `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'` — allows WASM in offscreen document

### `content.js` — The Eval Dump Tool
**Purpose:** Finds finished games, collects PGN + timestamps, sends to offscreen, dumps eval table to console.

**Key sections:**
- **Data layer** (`gameId`, `fetchGame`, `boardPgn`, `scrapeMoves`, `scrapeTimes`, `isFinished`, `toPgn`, `stableId`, `collect`, `normalizeTimes`)
- **Page helpers** (`sidebar`, `SAN_RE`, `nodeSan`, `moveNodes`, `plyIndex`, `listContainer`)
- **CSS injection** (`style()`) — injects `#ccr-css` with all styles (even though UI isn't used yet, keeps parity with later versions)
- **State** — `key`, `payload`, `status` (idle/waiting/analyzing/done/error), `done`, `total`, `marks`, `labels`, `evals`, `accuracy`, `depth: 14`, `cur`, `error`, `pendingPgn`, `lastErrorAt`
- **Render** — `ensureSummary`, `paint`, `renderBody`, `resultHtml`, `cardsHtml`, `classesHtml`, `footHtml`, `decorate`, `updateEvalBar` (mostly stubs/no-op in v0.1)
- **Analysis** — `start(payload)`: sends `analyze` message with `depth: 14`; `onMessage` handles `analysis-progress`, `analysis-done` (logs `console.table` of marks), `analysis-error`, `focus-panel`
- **Monitor** — `tick()` runs every 2.5s: detects game via `boardPgn()`, handles SPA navigation, calls `start(payload)` for finished games
- **MutationObserver** — re-applies dots on sidebar re-renders

**v0.1 specific:** No `cachedAnalysis`, no `cancelAnalysis`, no `times` in state, `onMessage` has no PGN staleness guard. The `analysis-done` handler logs a `console.table` of every move with `ply`, `cls`, `cpLoss`, `acc`, `san`.

### `background.js` — Service Worker
**Purpose:** Owns the offscreen document lifecycle and relays messages between content script and offscreen doc.

**Key functions:**
- `ensureOffscreen()` — creates offscreen document via `chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WORKERS'] })` with retry logic
- `toOffscreen(msg, tries=10)` — sends message to offscreen doc with retry (offscreen doc may not be ready immediately)
- `chrome.runtime.onMessage` listener:
  - `analyze` from content script → `ensureOffscreen()` → `toOffscreen({ type: 'analyze-run', tabId, pgn, depth: msg.depth || 14 })`
  - `analysis-progress|analysis-done|analysis-error` from offscreen → `chrome.tabs.sendMessage(tabId, msg)`
- `chrome.action.onClicked` — sends `focus-panel` to current tab (scrolls sidebar to report)

### `offscreen.js` — Offscreen Document (Engine Runner)
**Purpose:** Runs Stockfish WASM away from the page (CSP), evaluates every position, returns evals.

**Flow:**
1. `openingsReady` — fetches `openings.json` (not used in v0.1, but loaded for parity)
2. `chrome.runtime.onMessage` listens for `analyze-run`
3. `run({ tabId, pgn, depth=14 })`:
   - Loads PGN via `chess.js`, gets verbose move history
   - Builds FEN array: `[moves[0].before, ...moves.map(m => m.after)]`
   - Detects terminal positions (mate/stalemate) via `terminalEval()`
   - Creates `EnginePool(poolSize(6), 16)` — 6 engines, 16 MB hash each
   - `pool.map(queue, async (engine, i) => { lines = await engine.analyse(fen, { depth }); evals[i] = linesToEval(lines, turn) })`
   - Sends `analysis-progress` every 3 positions
   - On done: `send({ type: 'analysis-done', tabId, pgn, evals: evals.map(e => ({ win, cp, text, best })), result, depth, engine: 'sf17-d14' })`

**v0.1 specific:** No `multipv`, no `openings` passed to classify, no `marks`/`labels`/`accuracy` in payload — just raw evals.

### `engine.js` — UCI Wrapper + EnginePool (v1)
**Exports:**
- `winFromCp(cp)` — centipawns → win% (lichess sigmoid)
- `class Engine` — single Stockfish WASM worker
  - Constructor: `new Worker('engine/stockfish-17-lite-single.js')`, `hash=32MB`
  - `#init()` — sends `uci`, waits for `uciok`, sends `setoption name Hash value 32`
  - `analyse(fen, { depth })` — sends `position fen <fen>`, `go depth <depth>`, returns parsed lines
  - `stop()` — sends `stop`, waits for `bestmove`
  - `dispose()` — `worker.terminate()`
- `class EnginePool` — manages N engines
  - `constructor(poolSize, hashMb)` — creates `poolSize` engines
  - `map(items, fn)` — runs `fn(engine, item)` in parallel across pool
  - `stopAll()` / `dispose()` — stops all engines
- `poolSize(n)` — helper returning pool size
- `linesToEval(lines, turn)` — converts UCI lines to `{ win, cp, text, best, pv, second }`
- `terminalEval(chess)` — returns `{ win: 100/0/50, mate: ±N, cp: 0, text }` for mate/stalemate

**v0.1 specific:** No `ucinewgame`/`isready` handshake per search, no `cancelRequested` checks, no `EnginePool.stopAll`, depth fixed at 14, no `multipv` param.

### `page.js` — Main-World Bridge
**Purpose:** Runs in page's main world (bypasses CSP), listens for `get-pgn` message from content script, posts board PGN back.

```js
window.addEventListener('message', e => {
  if (e.data.type === 'get-pgn') {
    const board = document.querySelector('wc-chess-board, chess-board');
    // ... extracts PGN from chess.com's board component
    window.postMessage({ source: TAG + '-page', pgn, flipped }, location.origin);
  }
});
```

### `offscreen.html` — Offscreen Document Host
Tiny HTML page that loads `offscreen.js` as a module:
```html
<script type="module" src="offscreen.js"></script>
```

### `engine/` — Stockfish 17 Lite (Single-Threaded WASM)
- `stockfish-17-lite-single.js` — WASM loader (instantiates Stockfish, exposes `postMessage`/`onmessage` UCI interface)
- `stockfish-17-lite-single.wasm` — ~7 MB compiled binary
- `LICENSE-stockfish.txt` — GPL-3.0 license text

### `lib/` — chess.js (PGN/FEN Parser)
- `chess.js` — Full chess.js library (move generation, PGN load, FEN, validation)
- `LICENSE-chess.js.txt` — BSD-3-Clause license

### `.gitignore`
```
*.swp
*.swo
.DS_Store
.Rhistory
notes/
*.log
```

### `LICENSE`
Full GPL-3.0 text. Required because Stockfish is GPL-licensed and bundled.

---

## How to Test v0.1.0

1. Load unpacked extension in Chrome (`chrome://extensions` → Developer mode → Load unpacked → select `v0.1.0/`)
2. Open a finished game on chess.com (e.g., `https://www.chess.com/game/live/12345678`)
3. Open DevTools console
4. You should see:
   ```
   [ccr] analysis-progress { done: 3, total: 42 }
   [ccr] analysis-progress { done: 6, total: 42 }
   ...
   [ccr] analysis-done { ... }
   ```
   And a `console.table` with every move's classification.

---

## Next Version (v0.2.0)
Adds the inline sidebar report: result header, accuracy rings, eval bar, move badges, class table. Classification is a simple centipawn ladder (5 classes: best/good/inaccuracy/mistake/blunder).

Copyright (C) 2026 Adnan Muhannad Adi
