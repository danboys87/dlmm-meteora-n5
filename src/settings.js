'use strict';
// Pengaturan yang bisa diubah dari dashboard, disimpan terpisah dari state posisi
// di DATA_DIR/settings.json agar bertahan restart dan tidak tertimpa saveState().
const fs = require('fs');
const path = require('path');
const { FEE_TVL_PRESETS } = require('./config');

const EMERGENCY_PRESETS = [20, 30];

function settingsPath(cfg) { return path.join(cfg.dataDir, 'settings.json'); }

function normalizeFeeTvlPreset(value) {
  const n = Number(value);
  return FEE_TVL_PRESETS.find((p) => Math.abs(p - n) < 1e-9) ?? null;
}
function normalizeEmergencyPreset(value) {
  const n = Number(value);
  return EMERGENCY_PRESETS.find((p) => Math.abs(p - n) < 1e-9) ?? null;
}

function loadSettings(cfg) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(cfg), 'utf8'));
    const out = {};
    const feeTvl30mPct = normalizeFeeTvlPreset(raw?.feeTvl30mPct);
    if (feeTvl30mPct != null) out.feeTvl30mPct = feeTvl30mPct;
    const emergencyDropPct = normalizeEmergencyPreset(raw?.emergencyDropPct);
    if (emergencyDropPct != null) out.emergencyDropPct = emergencyDropPct;
    return out;
  } catch {
    return {};
  }
}

function saveSettings(cfg, patch) {
  const next = { ...loadSettings(cfg), ...patch };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = settingsPath(cfg) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, settingsPath(cfg));
  return next;
}

function saveFeeTvlPreset(cfg, value) {
  const feeTvl30mPct = normalizeFeeTvlPreset(value);
  if (feeTvl30mPct == null) {
    throw new Error(`Fee/TVL 30m harus salah satu preset ${FEE_TVL_PRESETS.join('/')}%.`);
  }
  saveSettings(cfg, { feeTvl30mPct });
  return feeTvl30mPct;
}
function saveEmergencyPreset(cfg, value) {
  const emergencyDropPct = normalizeEmergencyPreset(value);
  if (emergencyDropPct == null) {
    throw new Error(`Emergency stop harus salah satu preset ${EMERGENCY_PRESETS.join('/')}%.`);
  }
  saveSettings(cfg, { emergencyDropPct });
  return emergencyDropPct;
}

// Pilihan dashboard (persisten) mengoverride env/default, dibaca ulang tiap
// siklus, jadi perubahan berlaku mulai siklus berikutnya tanpa restart.
function resolveFeeTvl(cfg) {
  const saved = loadSettings(cfg).feeTvl30mPct;
  return saved == null
    ? { feeTvl30mPct: cfg.feeTvl30mPct, source: 'env' }
    : { feeTvl30mPct: saved, source: 'dashboard' };
}
function resolveEmergency(cfg) {
  const saved = loadSettings(cfg).emergencyDropPct;
  return saved == null
    ? { emergencyDropPct: cfg.emergencyDropPct, source: 'env' }
    : { emergencyDropPct: saved, source: 'dashboard' };
}

function effectiveConfig(cfg) {
  const fee = resolveFeeTvl(cfg);
  const em = resolveEmergency(cfg);
  return {
    ...cfg,
    feeTvl30mPct: fee.feeTvl30mPct, feeTvlSource: fee.source,
    emergencyDropPct: em.emergencyDropPct, emergencySource: em.source,
  };
}

module.exports = {
  EMERGENCY_PRESETS,
  settingsPath,
  normalizeFeeTvlPreset,
  normalizeEmergencyPreset,
  loadSettings,
  saveFeeTvlPreset,
  saveEmergencyPreset,
  resolveFeeTvl,
  resolveEmergency,
  effectiveConfig,
};
