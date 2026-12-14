'use strict';
// State persisten JSON di DATA_DIR (di Railway: arahkan ke volume, mis. /data).
const fs = require('fs');
const path = require('path');

function statePath(cfg) { return path.join(cfg.dataDir, 'state.json'); }

function loadState(cfg) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(cfg), 'utf8'));
    return { position: null, history: [], closedPnlUsd: 0, ...s };
  } catch {
    return { position: null, history: [], closedPnlUsd: 0 };
  }
}
function saveState(cfg, state) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = statePath(cfg) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath(cfg));
}
function killSwitchFile(cfg) {
  return fs.existsSync(path.join(cfg.dataDir, 'STOP'));
}
module.exports = { loadState, saveState, killSwitchFile };
