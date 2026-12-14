'use strict';
// Pengaturan yang bisa diubah dari dashboard, disimpan terpisah dari state posisi
// di DATA_DIR/settings.json agar bertahan restart dan tidak tertimpa saveState().
const fs = require('fs');
const path = require('path');
const { FEE_TVL_PRESETS } = require('./config');

function settingsPath(cfg) { return path.join(cfg.dataDir, 'settings.json'); }

function normalizeFeeTvlPreset(value) {
  const n = Number(value);
  return FEE_TVL_PRESETS.find((p) => Math.abs(p - n) < 1e-9) ?? null;
}

function loadSettings(cfg) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(cfg), 'utf8'));
    const feeTvl30mPct = normalizeFeeTvlPreset(raw?.feeTvl30mPct);
    return feeTvl30mPct == null ? {} : { feeTvl30mPct };
  } catch {
    return {};
  }
}

function saveFeeTvlPreset(cfg, value) {
  const feeTvl30mPct = normalizeFeeTvlPreset(value);
  if (feeTvl30mPct == null) {
    throw new Error(`Fee/TVL 30m harus salah satu preset ${FEE_TVL_PRESETS.join('/')}%.`);
  }
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = settingsPath(cfg) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ feeTvl30mPct }, null, 2) + '\n');
  fs.renameSync(tmp, settingsPath(cfg));
  return feeTvl30mPct;
}

// Ambang aktif: pilihan dashboard (persisten) mengoverride env/default.
// Dibaca ulang tiap siklus, jadi perubahan berlaku mulai siklus berikutnya
// tanpa restart dan tanpa mengubah posisi yang sedang terbuka.
function resolveFeeTvl(cfg) {
  const saved = loadSettings(cfg).feeTvl30mPct;
  return saved == null
    ? { feeTvl30mPct: cfg.feeTvl30mPct, source: 'env' }
    : { feeTvl30mPct: saved, source: 'dashboard' };
}

function effectiveConfig(cfg) {
  const { feeTvl30mPct, source } = resolveFeeTvl(cfg);
  return { ...cfg, feeTvl30mPct, feeTvlSource: source };
}

module.exports = {
  settingsPath,
  normalizeFeeTvlPreset,
  loadSettings,
  saveFeeTvlPreset,
  resolveFeeTvl,
  effectiveConfig,
};
