'use strict';
// Konfigurasi dari environment variable. Tidak ada secret di kode/repo:
// private key hanya dibaca dari sealed variable saat LIVE_TRADING=true.

const FEE_TVL_PRESETS = [0.3, 0.5, 1];

function num(env, key, def) {
  const v = env[key];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${key} harus angka, dapat: ${v}`);
  return n;
}
function bool(env, key, def) {
  const v = env[key];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function loadConfig(env = process.env) {
  const feeTvl = num(env, 'FEE_TVL_30M_PCT', 1);
  if (!FEE_TVL_PRESETS.includes(feeTvl)) {
    throw new Error(`FEE_TVL_30M_PCT harus salah satu preset ${FEE_TVL_PRESETS.join('/')} (dapat ${feeTvl})`);
  }
  const cfg = {
    // Mode
    liveTrading: bool(env, 'LIVE_TRADING', false),
    killSwitch: bool(env, 'KILL_SWITCH', false),
    // Modal & sizing
    capitalUsd: num(env, 'CAPITAL_USD', 100),
    maxPoolTvlFrac: num(env, 'MAX_POOL_TVL_FRAC', 0.05),
    reserveSol: num(env, 'RESERVE_SOL', 0.15),
    dailyLossLimitUsd: num(env, 'DAILY_LOSS_LIMIT_USD', 20),
    // Screener N5
    feeTvl30mPct: feeTvl,
    maxPump1hPct: num(env, 'MAX_PUMP_1H_PCT', 15),
    maxPump24hPct: num(env, 'MAX_PUMP_24H_PCT', 50),
    minPoolAgeH: num(env, 'MIN_POOL_AGE_H', 24),
    minTvlUsd: num(env, 'MIN_TVL_USD', 10000),
    minBinStep: num(env, 'MIN_BIN_STEP', 100),
    maxBinStep: num(env, 'MAX_BIN_STEP', 400),
    maxVol1hOf24h: num(env, 'MAX_VOL_1H_OF_24H', 0.5),
    maxRugcheckScore: num(env, 'MAX_RUGCHECK_SCORE', 50),
    maxTop10Hold: num(env, 'MAX_TOP10_HOLD', 0.3),
    maxDevHold: num(env, 'MAX_DEV_HOLD', 0.1),
    // Posisi / exit N5
    rangeDownPct: num(env, 'RANGE_DOWN_PCT', 50),
    upperBufferBins: num(env, 'UPPER_BUFFER_BINS', 5),
    reshapeBins: num(env, 'RESHAPE_BINS', 5),
    maxReshapes: num(env, 'MAX_RESHAPES', 3),
    tpPnlPct: num(env, 'TP_PNL_PCT', 20),
    emergencyDropPct: num(env, 'EMERGENCY_DROP_PCT', 20),
    maxHoldHours: num(env, 'MAX_HOLD_HOURS', 12),
    oorAboveMinutes: num(env, 'OOR_ABOVE_MINUTES', 60),
    // Pair/pool yang kena emergency stop tidak dibuka lagi selama masa ini.
    emergencyCooldownHours: num(env, 'EMERGENCY_COOLDOWN_HOURS', 48),
    cycleMinutes: num(env, 'CYCLE_MINUTES', 5),
    manageMinutes: num(env, 'MANAGE_MINUTES', 1),
    // Infrastruktur
    dataDir: env.DATA_DIR || './data',
    port: num(env, 'PORT', 3000),
    dashboardPassword: env.DASHBOARD_PASSWORD || '',
    solanaRpcUrl: env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    slippageBps: num(env, 'SLIPPAGE_BPS', 300),
    maxPriceImpactPct: num(env, 'MAX_PRICE_IMPACT_PCT', 3),
    telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: env.TELEGRAM_CHAT_ID || '',
    // Hanya dibaca, tidak pernah dilog. Diisi Danang sendiri sebagai sealed variable.
    walletPrivateKey: env.WALLET_PRIVATE_KEY || '',
  };
  if (cfg.liveTrading && !cfg.walletPrivateKey) {
    throw new Error('LIVE_TRADING=true tetapi WALLET_PRIVATE_KEY kosong. Isi sebagai sealed Railway variable, atau set LIVE_TRADING=false untuk dry-run.');
  }
  if (cfg.capitalUsd <= 0) throw new Error('CAPITAL_USD harus > 0');
  return cfg;
}

module.exports = { loadConfig, FEE_TVL_PRESETS };
