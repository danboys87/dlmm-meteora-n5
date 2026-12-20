'use strict';
const http = require('http');
const crypto = require('crypto');
const strategy = require('./strategy');
const clients = require('./clients');
const { FEE_TVL_PRESETS } = require('./config');
const { loadState, saveState, killSwitchFile } = require('./state');
const { effectiveConfig, resolveFeeTvl, resolveEmergency, saveFeeTvlPreset, saveEmergencyPreset, normalizeFeeTvlPreset, normalizeEmergencyPreset, EMERGENCY_PRESETS } = require('./settings');

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function notify(cfg, text) {
  if (!cfg.telegramBotToken || !cfg.telegramChatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${cfg.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.telegramChatId, text }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) { log(`telegram gagal: ${e.message}`); }
}

function poolPrice(pool) {
  // datapi: current_price = harga token_x dalam token_y (SOL) untuk pool X-SOL.
  const p = Number(pool?.current_price);
  return p > 0 ? p : null;
}

// Cooldown emergency: pair/pool yang baru kena emergency stop tidak dibuka
// lagi selama cfg.emergencyCooldownHours (default 48 jam = 2x24 jam), dihitung
// dari riwayat close. Cocok berdasarkan alamat pool ATAU nama pair, supaya
// pool lain dengan pair sama ikut terblokir.
function emergencyCooldowns(cfg, state, nowMs = Date.now()) {
  const hours = Number(cfg.emergencyCooldownHours ?? 48);
  if (!(hours > 0)) return [];
  const until = new Map();
  for (const h of state?.history || []) {
    if (!/emergency/i.test(h.reason || '') || !h.closedAt) continue;
    const end = new Date(h.closedAt).getTime() + hours * 3600_000;
    if (end <= nowMs) continue;
    const key = h.pool || h.name;
    if (!until.has(key) || until.get(key).untilMs < end) {
      until.set(key, { name: h.name, pool: h.pool || null, untilMs: end });
    }
  }
  return [...until.values()].sort((a, b) => b.untilMs - a.untilMs);
}
function cooldownFor(pool, cooldowns) {
  return cooldowns.find((c) => (c.pool && c.pool === pool.address) || c.name === pool.name) || null;
}

async function screen(cfg, state) {
  const cooldowns = emergencyCooldowns(cfg, state);
  const universe = await clients.fetchUniverse(cfg);
  const scored = universe
    .map((p) => ({ pool: p, reasons: strategy.basicFilterReasons(p, cfg) }))
    .sort((a, b) => (strategy.feeTvl30m(b.pool) || 0) - (strategy.feeTvl30m(a.pool) || 0));
  const basic = scored.filter((r) => r.reasons.length === 0);
  log(`screener: ${universe.length} pool dicek, ${basic.length} lolos filter dasar (Fee/TVL 30m >= ${cfg.feeTvl30mPct}%)`);
  // Ringkasan untuk tab Screener dashboard: 15 pool teratas menurut Fee/TVL,
  // ditambah pool yang lolos filter dasar bila belum termasuk 15 teratas,
  // supaya pair yang lolos selalu kelihatan dan bisa ditandai.
  const shown = scored.slice(0, 15);
  for (const r of basic) {
    if (shown.length >= 20) break;
    if (!shown.some((x) => x.pool.address === r.pool.address)) shown.push(r);
  }
  const candidates = shown.map(({ pool, reasons }) => {
    const cd = cooldownFor(pool, cooldowns);
    return {
      name: pool.name,
      address: pool.address,
      feeTvl30mPct: strategy.feeTvl30m(pool),
      tvlUsd: Number(pool.tvl) || null,
      binStep: Number(pool.pool_config?.bin_step) || null,
      passBasic: reasons.length === 0 && !cd,
      passAll: false,
      status: cd
        ? `cooldown emergency sampai ${new Date(cd.untilMs).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })} WIB`
        : (reasons.length ? reasons[0] : 'lolos filter dasar'),
    };
  });
  const mark = (pool, status, passAll = false) => {
    const c = candidates.find((x) => x.address === pool.address);
    if (c) { c.status = status; if (passAll) c.passAll = true; }
  };
  for (const { pool } of basic.slice(0, 20)) {
    const cd = cooldownFor(pool, cooldowns);
    if (cd) {
      log(`  skip ${pool.name}: cooldown emergency sampai ${new Date(cd.untilMs).toISOString()}`);
      continue;
    }
    const { pump1h, pump24h } = await clients.pumpChanges(pool.address);
    const pr = strategy.pumpReasons(pump1h, pump24h, cfg);
    if (pr.length) { log(`  skip ${pool.name}: ${pr.join('; ')}`); mark(pool, pr[0]); continue; }
    const report = await clients.fetchRugCheck(pool.token_x.address);
    const rr = strategy.rugcheckReasons(report, cfg);
    if (rr.length) { log(`  skip ${pool.name}: ${rr.join('; ')}`); mark(pool, rr[0]); continue; }
    log(`  PASS ${pool.name} fee/TVL30m=${strategy.feeTvl30m(pool).toFixed(2)}% TVL=$${Number(pool.tvl).toFixed(0)}`);
    mark(pool, 'PASS — dibuka', true);
    return { pool, candidates, checked: universe.length, basicPass: basic.length };
  }
  return { pool: null, candidates, checked: universe.length, basicPass: basic.length };
}

function dayPnlUsd(state, nowMs = Date.now()) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return state.history
    .filter((h) => h.closedAt && h.closedAt.slice(0, 10) === day)
    .reduce((s, h) => s + (h.pnlUsd || 0), 0);
}

async function openPosition(cfg, state, pool, live) {
  const equity = cfg.capitalUsd + state.closedPnlUsd;
  const sizeUsd = strategy.positionSizeUsd(equity, pool.tvl, cfg);
  if (sizeUsd < 10) { log(`ukuran posisi $${sizeUsd.toFixed(2)} terlalu kecil, lewati`); return; }
  const price = poolPrice(pool);
  if (!price) { log(`harga ${pool.name} tidak tersedia, lewati`); return; }
  const binStep = Number(pool.pool_config.bin_step);
  const binsBelow = strategy.binsBelowFor(binStep, cfg.rangeDownPct);
  const pos = {
    pool: pool.address,
    name: pool.name,
    mintX: pool.token_x.address,
    binStep,
    binsBelow,
    entryPrice: price,
    rangeLow: price * strategy.binPriceFactor(binStep, -binsBelow),
    rangeHigh: price * strategy.binPriceFactor(binStep, cfg.upperBufferBins),
    modalUsd: sizeUsd,
    feeAccruedUsd: 0,
    compoundedFeeUsd: 0,
    reshapeCount: 0,
    lastReshapeBinOffset: 0,
    oorAboveSinceMs: null,
    openedAtMs: Date.now(),
    lastCheckMs: Date.now(),
    lastPrice: price,
    lastPnlUsd: 0,
    lastPnlPct: 0,
    mode: cfg.liveTrading ? 'live' : 'paper',
    positionPubKey: null,
  };
  if (live) {
    const solUsd = await clients.solUsdPrice();
    const opened = await live.open(pool.address, sizeUsd / solUsd, binsBelow, cfg.upperBufferBins);
    pos.positionPubKey = opened.positionPubKey;
    pos.solAmount = sizeUsd / solUsd;
  }
  state.position = pos;
  saveState(cfg, state);
  const msg = `${cfg.liveTrading ? '[LIVE]' : '[DRY RUN]'} Buka posisi N5 ${pool.name}: $${sizeUsd.toFixed(2)}, range -${cfg.rangeDownPct}%..+${cfg.upperBufferBins} bin, reshape tiap -${cfg.reshapeBins} bin, TP +${cfg.tpPnlPct}%, emergency -${cfg.emergencyDropPct}%, maks ${cfg.maxHoldHours}j`;
  log(msg);
  await notify(cfg, msg);
}

async function closePosition(cfg, state, reason, price, live) {
  const pos = state.position;
  const { pnlUsd, pnlPct } = strategy.estimatePnl(pos, price);
  if (live && pos.positionPubKey) {
    await live.close(pos.pool, pos.positionPubKey, pos.mintX);
  }
  const record = {
    name: pos.name, pool: pos.pool, mode: pos.mode,
    openedAt: new Date(pos.openedAtMs).toISOString(),
    closedAt: new Date().toISOString(),
    reason, modalUsd: pos.modalUsd, pnlUsd, pnlPct,
    feeAccruedUsd: (pos.compoundedFeeUsd || 0) + (pos.feeAccruedUsd || 0), reshapeCount: pos.reshapeCount,
  };
  state.history.push(record);
  state.closedPnlUsd += pnlUsd;
  state.position = null;
  saveState(cfg, state);
  const msg = `${cfg.liveTrading ? '[LIVE]' : '[DRY RUN]'} Close ${pos.name} (${reason}): PnL estimasi ${pnlUsd >= 0 ? '+' : ''}$${pnlUsd.toFixed(2)} (${pnlPct.toFixed(2)}%), reshape ${pos.reshapeCount}x`;
  log(msg);
  await notify(cfg, msg);
}

async function manualClose(cfg, live) {
  const state = loadState(cfg);
  if (!state.position) return { ok: false, detail: 'tidak ada posisi terbuka' };
  const pool = await clients.fetchPool(state.position.pool);
  const price = poolPrice(pool);
  if (!price) return { ok: false, detail: `harga ${state.position.name} tidak tersedia, posisi tidak ditutup` };
  const name = state.position.name;
  await closePosition(cfg, state, 'manual (dashboard)', price, live);
  return { ok: true, detail: `posisi ${name} ditutup manual` };
}

async function managePosition(cfg, state, live) {
  const pos = state.position;
  const pool = await clients.fetchPool(pos.pool);
  const price = poolPrice(pool);
  if (!price) { log(`harga ${pos.name} tidak tersedia, management dilewati siklus ini`); return; }
  const now = Date.now();
  // Akru fee estimasi saat dalam range: pangsa modal/TVL dari fee 30m pool.
  if (price >= pos.rangeLow && price <= pos.rangeHigh) {
    const fees30m = Number(pool.fees?.['30m']) || 0;
    const share = pos.modalUsd / Math.max(Number(pool.tvl) || 1, 1);
    pos.feeAccruedUsd += share * fees30m * ((now - pos.lastCheckMs) / (30 * 60_000));
  }
  pos.lastCheckMs = now;
  pos.oorAboveSinceMs = price > pos.rangeHigh ? (pos.oorAboveSinceMs || now) : null;
  const decision = strategy.manageDecision(pos, { price }, cfg, now);
  const { pnlUsd, pnlPct } = strategy.estimatePnl(pos, price);
  pos.lastPrice = price;
  pos.lastPnlUsd = pnlUsd;
  pos.lastPnlPct = pnlPct;
  log(`posisi ${pos.name}: harga ${price} (${((price / pos.entryPrice - 1) * 100).toFixed(2)}% dari entry), PnL est ${pnlPct.toFixed(2)}%, fee $${((pos.compoundedFeeUsd || 0) + pos.feeAccruedUsd).toFixed(2)}, reshape ${pos.reshapeCount}x -> ${decision.action} (${decision.reason})`);
  if (decision.action === 'close') {
    await closePosition(cfg, state, decision.reason, price, live);
    return;
  }
  if (decision.action === 'reshape') {
    // Compound fee ke modal, geser range mengikuti harga turun. Maks cfg.maxReshapes kali.
    // Live: tutup posisi lama lalu buka baru di range bergeser (fee ikut ter-compound
    // karena hasil close kembali ke wallet sebelum open ulang).
    pos.compoundedFeeUsd += pos.feeAccruedUsd;
    pos.modalUsd += pos.feeAccruedUsd;
    pos.feeAccruedUsd = 0;
    pos.reshapeCount += 1;
    pos.lastReshapeBinOffset = decision.binOffset;
    pos.rangeLow = price * strategy.binPriceFactor(pos.binStep, -pos.binsBelow);
    pos.rangeHigh = price * strategy.binPriceFactor(pos.binStep, cfg.upperBufferBins);
    if (live && pos.positionPubKey) {
      await live.close(pos.pool, pos.positionPubKey, pos.mintX);
      const solUsd = await clients.solUsdPrice();
      const opened = await live.open(pos.pool, pos.modalUsd / solUsd, pos.binsBelow, cfg.upperBufferBins);
      pos.positionPubKey = opened.positionPubKey;
      pos.solAmount = pos.modalUsd / solUsd;
    }
    log(`reshape #${pos.reshapeCount} ${pos.name}: range digeser, modal sekarang $${pos.modalUsd.toFixed(2)}`);
    await notify(cfg, `${cfg.liveTrading ? '[LIVE]' : '[DRY RUN]'} Reshape #${pos.reshapeCount} ${pos.name}, fee di-compound, modal $${pos.modalUsd.toFixed(2)}`);
  }
  saveState(cfg, state);
}

async function cycle(baseCfg, live) {
  // Ambang Fee/TVL dibaca ulang di awal tiap siklus: pilihan dashboard yang
  // tersimpan di DATA_DIR mengoverride env dan berlaku mulai siklus ini,
  // tanpa restart. Posisi terbuka tidak diubah oleh perubahan ambang.
  const cfg = effectiveConfig(baseCfg);
  const state = loadState(cfg);
  const base = { at: new Date().toISOString(), feeTvl30mPct: cfg.feeTvl30mPct, feeTvlSource: cfg.feeTvlSource };
  if (state.position) {
    await managePosition(cfg, state, live);
    return { ...base, action: 'manage', detail: `management ${state.position?.name || 'posisi'}` };
  }
  if (cfg.killSwitch || killSwitchFile(cfg)) {
    log('kill switch aktif, tidak membuka posisi baru');
    return { ...base, action: 'skip', detail: 'kill switch aktif' };
  }
  const dp = dayPnlUsd(state);
  if (dp <= -cfg.dailyLossLimitUsd) {
    log(`batas rugi harian tercapai (PnL hari ini $${dp.toFixed(2)}), tidak membuka posisi baru`);
    return { ...base, action: 'skip', detail: 'batas rugi harian tercapai' };
  }
  const { pool, candidates, checked, basicPass } = await screen(cfg, state);
  const screener = { at: base.at, checked, basicPass, candidates };
  if (!pool) {
    log('tidak ada pool lolos semua filter N5 siklus ini');
    return { ...base, action: 'screen', detail: 'tidak ada pool lolos semua filter', screener };
  }
  await openPosition(cfg, state, pool, live);
  return { ...base, action: 'open', detail: `buka ${pool.name}`, screener };
}

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function fmtPct(v) { return String(v).replace('.', ',') + '%'; }

function dashboardStatus(cfg, runtime = {}) {
  const state = loadState(cfg);
  const { feeTvl30mPct, source } = resolveFeeTvl(cfg);
  const em = resolveEmergency(cfg);
  return {
    mode: cfg.liveTrading ? 'LIVE' : 'DRY RUN (paper)',
    capitalUsd: cfg.capitalUsd,
    feeTvl30mPct,
    feeTvlSource: source,
    feeTvlPresets: FEE_TVL_PRESETS,
    feeTvlChangeEnabled: Boolean(cfg.dashboardPassword),
    emergencyDropPct: em.emergencyDropPct,
    emergencySource: em.source,
    emergencyPresets: EMERGENCY_PRESETS,
    equityUsd: cfg.capitalUsd + state.closedPnlUsd,
    closedPnlUsd: state.closedPnlUsd,
    closedCount: state.history.length,
    position: state.position,
    lastCycle: runtime.lastCycle || null,
    screener: runtime.lastCycle?.screener || runtime.screener || null,
    history: [...state.history].reverse(),
    emergencyCooldowns: emergencyCooldowns(cfg, state).map((c) => ({ name: c.name, pool: c.pool, until: new Date(c.untilMs).toISOString() })),
    emergencyCooldownHours: cfg.emergencyCooldownHours ?? 48,
  };
}

function dashboardHtml(cfg, runtime, csrfToken, notice = '', monthParam = '') {
  const st = dashboardStatus(cfg, runtime);
  const pos = st.position;
  const money = (v) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
  const signed = (v) => `${v >= 0 ? '+' : '-'}${money(Math.abs(v)).replace('-', '')}`;
  const cls = (v) => (v >= 0 ? 'pos' : 'neg');
  const buttons = FEE_TVL_PRESETS.map((preset) => {
    const active = preset === st.feeTvl30mPct;
    const disabled = !st.feeTvlChangeEnabled;
    return `<form method="post" action="/settings/fee-tvl">
      <input type="hidden" name="csrf" value="${csrfToken}">
      <button type="submit" name="feeTvl30mPct" value="${preset}" ${disabled ? 'disabled' : ''}
        class="preset${active ? ' active' : ''}">${fmtPct(preset)}${active ? ' (aktif)' : ''}</button>
    </form>`;
  }).join('');
  const emButtons = EMERGENCY_PRESETS.map((preset) => {
    const active = preset === st.emergencyDropPct;
    const disabled = !st.feeTvlChangeEnabled;
    return `<form method="post" action="/settings/emergency">
      <input type="hidden" name="csrf" value="${csrfToken}">
      <button type="submit" name="emergencyDropPct" value="${preset}" ${disabled ? 'disabled' : ''}
        class="preset${active ? ' active' : ''}">-${preset}%${active ? ' (aktif)' : ''}</button>
    </form>`;
  }).join('');
  const last = st.lastCycle
    ? `${escapeHtml(st.lastCycle.detail)} · ${escapeHtml(new Date(st.lastCycle.at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }))} WIB`
    : 'menunggu siklus pertama';
  const wins = st.history.filter((h) => h.pnlUsd > 0).length;
  const losses = st.history.filter((h) => h.pnlUsd < 0).length;
  const posCard = pos ? `
    <div class="card">
      <div class="row"><strong>${escapeHtml(pos.name)}</strong><span class="badge">OPEN</span></div>
      <div class="grid">
        <div><span>Modal</span><strong>${money(Number(pos.modalUsd))}</strong></div>
        <div><span>Fee terkumpul</span><strong>${money(Number(pos.compoundedFeeUsd || 0) + Number(pos.feeAccruedUsd || 0))}</strong></div>
        <div><span>Reshape</span><strong>${pos.reshapeCount}x/${cfg.maxReshapes ?? 3}</strong></div>
        <div><span>Dibuka</span><strong>${escapeHtml(new Date(pos.openedAtMs).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }))} WIB</strong></div>
        <div><span>PnL floating</span><strong class="${cls(Number(pos.lastPnlUsd || 0))}">${signed(Number(pos.lastPnlUsd || 0))} (${Number(pos.lastPnlPct || 0) >= 0 ? '+' : ''}${Number(pos.lastPnlPct || 0).toFixed(2).replace('.', ',')}%)</strong></div>
        <div><span>Harga vs entry</span><strong>${pos.lastPrice ? ((Number(pos.lastPrice) / Number(pos.entryPrice) - 1) * 100).toFixed(2).replace('.', ',') + '%' : '-'}</strong></div>
      </div>
      <form method="post" action="/position/close" onsubmit="return confirm('Tutup posisi ${escapeHtml(pos.name)} sekarang di harga pasar?')" style="margin-top:14px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <button type="submit" class="preset" ${st.feeTvlChangeEnabled ? '' : 'disabled'} style="border-color:#5c2626;color:#ff8a8a">Tutup Posisi Manual</button>
      </form>
      ${st.feeTvlChangeEnabled ? '' : '<div class="note">Tombol close dinonaktifkan — isi DASHBOARD_PASSWORD untuk mengaktifkan.</div>'}
    </div>` : '<div class="card empty">Tidak ada posisi terbuka</div>';
  const hist = st.history.length ? st.history.slice(0, 10).map((h) => `
    <div class="hrow">
      <span>${escapeHtml(h.name)} <small>${escapeHtml(h.reason || '')} · reshape ${h.reshapeCount ?? 0}x</small></span>
      <strong class="${cls(h.pnlUsd)}">${signed(h.pnlUsd)}</strong>
    </div>`).join('') : '<div class="empty">Belum ada posisi close</div>';
  const scr = st.screener;
  const scrRows = scr?.candidates?.length ? scr.candidates.map((c) => `
    <div class="hrow"><span>${escapeHtml(c.name)}${c.passAll ? ' <span class="badge" style="background:#14301f;color:#3ddc84">PASS — DIBUKA</span>' : (c.passBasic ? ' <span class="badge" style="background:#3a2f14;color:#e3b341">LOLOS DASAR</span>' : '')} <small>TVL $${c.tvlUsd ? Math.round(c.tvlUsd/1000)+'rb' : '-'} · bin ${c.binStep ?? '-'} · ${escapeHtml(c.status)}</small></span>
    <strong>${c.feeTvl30mPct != null ? fmtPct(Number(c.feeTvl30mPct).toFixed(2)) : '-'}</strong></div>`).join('')
    : '<div class="empty">Belum ada hasil screener</div>';
  const passNames = scr?.candidates?.filter((c) => c.passBasic).map((c) => c.name) || [];
  const scrMeta = scr ? `${scr.checked} pool dicek · ${scr.basicPass} lolos filter dasar${passNames.length ? ': ' + passNames.join(', ') : ''}` : '';
  // Kalender PnL bulan berjalan (WIB) dari riwayat close.
  const nowWib = new Date(Date.now() + 7 * 3600_000);
  const mp = /^(\d{4})-(\d{2})$/.exec(monthParam || '');
  const y = mp ? +mp[1] : nowWib.getUTCFullYear();
  const m = mp ? Math.min(11, Math.max(0, +mp[2] - 1)) : nowWib.getUTCMonth();
  const prevM = new Date(Date.UTC(y, m - 1, 1)), nextM = new Date(Date.UTC(y, m + 1, 1));
  const ym = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const firstDow = (new Date(Date.UTC(y, m, 1)).getUTCDay() + 6) % 7;
  const byDay = {};
  for (const h of st.history) {
    if (!h.closedAt) continue;
    const d = new Date(new Date(h.closedAt).getTime() + 7 * 3600_000);
    if (d.getUTCFullYear() === y && d.getUTCMonth() === m) {
      byDay[d.getUTCDate()] = (byDay[d.getUTCDate()] || 0) + (h.pnlUsd || 0);
    }
  }
  const monthName = new Date(Date.UTC(y, m, 1)).toLocaleString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const calCells = Array.from({ length: firstDow }, () => '<div class="cell blank"></div>').join('')
    + Array.from({ length: daysInMonth }, (_, i) => {
      const d = i + 1, v = byDay[d];
      const k = v == null ? '' : (v >= 0 ? ' win' : ' lose');
      return `<div class="cell${k}"><span>${d}</span>${v == null ? '' : `<strong>${signed(v)}</strong>`}</div>`;
    }).join('');
  const monthPnl = Object.values(byDay).reduce((a, b) => a + b, 0);
  return `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>DLMM Meteora N5</title>
<style>
  *{box-sizing:border-box} body{margin:0;font-family:system-ui,sans-serif;background:#0f1420;color:#e8ecf4}
  .wrap{max-width:640px;margin:0 auto;padding:20px 16px 32px}
  .head{display:flex;align-items:center;gap:10px;margin-bottom:16px}
  h1{font-size:22px;margin:0}
  .badge{background:#1d2b45;color:#7db4ff;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:700}
  .badge.live{background:#3d1d1d;color:#ff8a8a}
  .card{background:#171f30;border:1px solid #24304a;border-radius:14px;padding:16px;margin-bottom:12px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:14px}
  .grid span{display:block;color:#8b96ad;font-size:12px;margin-bottom:2px}
  .grid strong{font-size:17px}
  .pos{color:#3ddc84}.neg{color:#ff6b6b}
  .row{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;font-size:17px}
  .empty{color:#8b96ad;text-align:center}
  h2{font-size:14px;color:#8b96ad;margin:18px 0 8px;text-transform:uppercase;letter-spacing:.06em}
  .presets{display:flex;gap:8px}.presets form{flex:1}
  .preset{width:100%;padding:10px;border-radius:10px;border:1px solid #2c3a57;background:#171f30;color:#e8ecf4;font-size:15px;cursor:pointer}
  .preset.active{border-color:#3ddc84;color:#3ddc84;font-weight:700}
  .preset:disabled{opacity:.45;cursor:not-allowed}
  .note{color:#8b96ad;font-size:13px;margin-top:8px}
  .notice{background:#14301f;border:1px solid #1f5136;color:#7fe6a8;border-radius:10px;padding:10px 14px;margin-bottom:12px}
  .hrow{display:flex;justify-content:space-between;gap:12px;padding:9px 2px;border-bottom:1px solid #22304c}
  .hrow:last-child{border-bottom:0}.hrow small{color:#8b96ad}
  .foot{color:#66738c;font-size:12px;margin-top:16px}
  .foot a{color:#7db4ff}
  .tabs{display:flex;gap:6px;margin-bottom:14px;overflow-x:auto}
  .tab{flex:1;white-space:nowrap;padding:9px 6px;border-radius:10px;border:1px solid #2c3a57;background:#131b2c;color:#8b96ad;font-size:13px;font-weight:600;cursor:pointer}
  .tab.active{background:#1d2b45;color:#fff;border-color:#35507e}
  .panel{display:none}.panel.active{display:block}
  .cal{display:grid;grid-template-columns:repeat(7,1fr);gap:5px}
  .cell{background:#131b2c;border:1px solid #22304c;border-radius:8px;min-height:52px;padding:5px;font-size:11px;color:#8b96ad}
  .cell strong{display:block;font-size:11px;margin-top:3px}
  .cell.win{border-color:#1f5136}.cell.win strong{color:#3ddc84}
  .cell.lose{border-color:#5c2626}.cell.lose strong{color:#ff6b6b}
  .cell.blank{background:transparent;border:0}
  .dow{display:grid;grid-template-columns:repeat(7,1fr);gap:5px;color:#66738c;font-size:11px;text-align:center;margin-bottom:5px}
  .rules{margin:0;padding-left:18px;line-height:1.9}
  .nav{color:#7db4ff;text-decoration:none;font-size:20px;padding:0 6px}
</style></head>
<body><div class="wrap">
  <div class="head"><h1>DLMM Meteora N5</h1><span class="badge${cfg.liveTrading ? ' live' : ''}">${cfg.liveTrading ? 'LIVE' : 'DRY RUN'}</span></div>
  ${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ''}
  <div class="tabs">
    <button class="tab active" data-tab="dashboard">Dashboard</button>
    <button class="tab" data-tab="screener">Screener</button>
    <button class="tab" data-tab="posisi">Posisi</button>
    <button class="tab" data-tab="kalender">Kalender PnL</button>
    <button class="tab" data-tab="strategi">Strategi</button>
  </div>
  <section class="panel active" id="tab-dashboard">
  <div class="card"><div class="grid">
    <div><span>Ekuitas</span><strong>${money(st.equityUsd)}</strong></div>
    <div><span>PnL close</span><strong class="${cls(st.closedPnlUsd)}">${signed(st.closedPnlUsd)}</strong></div>
    <div><span>Close</span><strong>${st.closedCount}</strong></div>
    <div><span>Menang/Kalah</span><strong>${wins}/${losses}</strong></div>
  </div></div>
  ${posCard}
  <h2>Riwayat close</h2>
  <div class="card">${hist}</div>
  </section>
  <section class="panel" id="tab-screener">
    <div class="note" style="margin:0 0 8px">${scrMeta}</div>
    <div class="card">${scrRows}</div>
  </section>
  <section class="panel" id="tab-posisi">
    ${posCard}
    <h2>Riwayat close</h2>
    <div class="card">${hist}</div>
  </section>
  <section class="panel" id="tab-kalender">
    <div class="row"><span><a class="nav" href="/?month=${ym(prevM)}#kalender">‹</a> <strong>${monthName}</strong> <a class="nav" href="/?month=${ym(nextM)}#kalender">›</a></span><strong class="${cls(monthPnl)}">${signed(monthPnl)}</strong></div>
    <div class="dow"><span>Sen</span><span>Sel</span><span>Rab</span><span>Kam</span><span>Jum</span><span>Sab</span><span>Min</span></div>
    <div class="cal">${calCells}</div>
  </section>
  <section class="panel" id="tab-strategi">
    <div class="card"><ul class="rules">
      <li>Modal $${st.capitalUsd} · 1 posisi · 50% Spot + 50% Bid-Ask ke -50%</li>
      <li>Fee/TVL 30m ≥ ${fmtPct(st.feeTvl30mPct)} · TVL ≥ $10rb · bin step 100–400</li>
      <li>Reshape tiap turun ${cfg.reshapeBins} bin + compound fee, maks ${cfg.maxReshapes ?? 3}x</li>
      <li>TP +${cfg.tpPnlPct}% · emergency -${st.emergencyDropPct}% · maks hold ${cfg.maxHoldHours} jam</li>
      <li>Out-of-range atas 1 jam → close</li>
      <li>Pair kena emergency → cooldown ${cfg.emergencyCooldownHours ?? 48} jam, tidak dibuka lagi</li>
    </ul></div>
    <h2>Fee/TVL 30m</h2>
    <div class="presets">${buttons}</div>
    <h2>Emergency stop</h2>
    <div class="presets">${emButtons}</div>
    ${st.feeTvlChangeEnabled ? '' : '<div class="note">Perubahan dinonaktifkan — isi DASHBOARD_PASSWORD untuk mengaktifkan tombol.</div>'}
  </section>
  <div class="foot">Siklus terakhir: ${last} · <a href="/api/status">JSON</a></div>
</div>
<script>
  const tabs=document.querySelectorAll('.tab');
  function show(id){tabs.forEach(t=>t.classList.toggle('active',t.dataset.tab===id));
    document.querySelectorAll('.panel').forEach(p=>p.classList.toggle('active',p.id==='tab-'+id));}
  tabs.forEach(t=>t.onclick=()=>{location.hash=t.dataset.tab;show(t.dataset.tab);});
  if(location.hash)show(location.hash.slice(1));
</script>
</body></html>`;
}

function isAuthorized(cfg, req) {
  if (!cfg.dashboardPassword) return true;
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Basic ')) return false;
  const given = Buffer.from(auth.slice(6), 'base64');
  const expected = Buffer.from(`admin:${cfg.dashboardPassword}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 8192) { reject(new Error('body terlalu besar')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function createDashboardServer(cfg, runtime = {}, options = {}) {
  const csrfToken = options.csrfToken || crypto.randomBytes(24).toString('hex');
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!isAuthorized(cfg, req)) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="dlmm-n5"' });
        return res.end('unauthorized');
      }
      if (req.method === 'GET' && url.pathname === '/') {
        const notice = url.searchParams.get('saved')
          ? `Ambang Fee/TVL 30m disimpan: ${fmtPct(url.searchParams.get('saved'))}. Berlaku mulai siklus berikutnya.`
          : url.searchParams.get('savedEmergency')
            ? `Emergency stop disimpan: -${url.searchParams.get('savedEmergency')}%. Berlaku mulai siklus berikutnya.`
            : '';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(dashboardHtml(cfg, runtime, csrfToken, notice, url.searchParams.get('month') || ''));
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(dashboardStatus(cfg, runtime), null, 2));
      }
      if (req.method === 'POST' && url.pathname === '/settings/fee-tvl') {
        // Perilaku aman: tanpa DASHBOARD_PASSWORD tidak ada endpoint tulis.
        if (!cfg.dashboardPassword) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Perubahan ambang dinonaktifkan: isi DASHBOARD_PASSWORD terlebih dahulu.');
        }
        const raw = await readBody(req);
        const params = (req.headers['content-type'] || '').includes('application/json')
          ? JSON.parse(raw || '{}')
          : Object.fromEntries(new URLSearchParams(raw));
        if (params.csrf !== csrfToken) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('token CSRF tidak valid');
        }
        const preset = normalizeFeeTvlPreset(params.feeTvl30mPct);
        if (preset == null) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end(`Fee/TVL 30m harus salah satu preset ${FEE_TVL_PRESETS.join('/')}%.`);
        }
        saveFeeTvlPreset(cfg, preset);
        log(`ambang Fee/TVL 30m diubah dari dashboard menjadi ${preset}% (berlaku siklus berikutnya)`);
        if ((req.headers.accept || '').includes('application/json')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, feeTvl30mPct: preset, source: 'dashboard', appliesFrom: 'next-cycle' }));
        }
        res.writeHead(303, { location: `/?saved=${preset}#strategi` });
        return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/settings/emergency') {
        if (!cfg.dashboardPassword) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Perubahan emergency dinonaktifkan: isi DASHBOARD_PASSWORD terlebih dahulu.');
        }
        const raw = await readBody(req);
        const params = (req.headers['content-type'] || '').includes('application/json')
          ? JSON.parse(raw || '{}')
          : Object.fromEntries(new URLSearchParams(raw));
        if (params.csrf !== csrfToken) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('token CSRF tidak valid');
        }
        const preset = normalizeEmergencyPreset(params.emergencyDropPct);
        if (preset == null) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end(`Emergency stop harus salah satu preset ${EMERGENCY_PRESETS.join('/')}%.`);
        }
        saveEmergencyPreset(cfg, preset);
        log(`emergency stop diubah dari dashboard menjadi -${preset}% (berlaku siklus berikutnya)`);
        if ((req.headers.accept || '').includes('application/json')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, emergencyDropPct: preset, source: 'dashboard', appliesFrom: 'next-cycle' }));
        }
        res.writeHead(303, { location: `/?savedEmergency=${preset}#strategi` });
        return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/position/close') {
        if (!cfg.dashboardPassword) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Close manual dinonaktifkan: isi DASHBOARD_PASSWORD terlebih dahulu.');
        }
        const raw = await readBody(req);
        const params = (req.headers['content-type'] || '').includes('application/json')
          ? JSON.parse(raw || '{}')
          : Object.fromEntries(new URLSearchParams(raw));
        if (params.csrf !== csrfToken) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('token CSRF tidak valid');
        }
        if (typeof runtime.closePosition !== 'function') {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('close manual tidak tersedia');
        }
        const result = await runtime.closePosition();
        log(`close manual dari dashboard: ${result.detail}`);
        if ((req.headers.accept || '').includes('application/json')) {
          res.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(result));
        }
        res.writeHead(303, { location: '/' });
        return res.end();
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(`error: ${e.message}`);
    }
  });
}

function startDashboard(cfg, runtime = {}) {
  const server = createDashboardServer(cfg, runtime);
  server.listen(cfg.port, () => log(`dashboard di port ${cfg.port}${cfg.dashboardPassword ? ' (password aktif, perubahan Fee/TVL diizinkan)' : ' (tanpa password: hanya baca, perubahan Fee/TVL dinonaktifkan)'}`));
  return server;
}

async function run(cfg) {
  let live = null;
  if (cfg.liveTrading) {
    const { LiveExecutor } = require('./live');
    live = new LiveExecutor(cfg, log);
    // Rekonsiliasi restart: bila state bilang ada posisi live, pastikan masih ada on-chain.
    const state = loadState(cfg);
    if (state.position?.positionPubKey) {
      const onChain = await live.findOnChainPositions(state.position.pool);
      if (!onChain.includes(state.position.positionPubKey)) {
        log('PERINGATAN: posisi di state tidak ditemukan on-chain. Bot berhenti agar tidak membuka posisi baru di atas posisi yang tidak jelas. Periksa manual, lalu perbaiki/hapus state.json di volume.');
        await notify(cfg, 'PERINGATAN DLMM N5: posisi state tidak ditemukan on-chain setelah restart, bot berhenti. Periksa manual.');
        process.exit(1);
      }
      log('rekonsiliasi restart: posisi live terkonfirmasi on-chain, lanjut management');
    }
  }
  const active = resolveFeeTvl(cfg);
  log(`DLMM Meteora N5 mulai: mode=${cfg.liveTrading ? 'LIVE' : 'DRY RUN (paper, tanpa wallet/transaksi)'}, modal $${cfg.capitalUsd}, Fee/TVL 30m >= ${active.feeTvl30mPct}% (sumber ${active.source}), screener ${cfg.cycleMinutes} menit, management ${cfg.manageMinutes} menit, data=${cfg.dataDir}`);
  const runtime = { lastCycle: null, closePosition: () => manualClose(cfg, live) };
  startDashboard(cfg, runtime);
  const tick = async () => {
    try { runtime.lastCycle = await cycle(cfg, live); } catch (e) {
      runtime.lastCycle = { at: new Date().toISOString(), action: 'error', detail: e.message, feeTvl30mPct: resolveFeeTvl(cfg).feeTvl30mPct };
      log(`error siklus: ${e.message}`);
      await notify(cfg, `Error bot DLMM N5: ${e.message}`);
    }
  };
  // Maks 1 posisi: ada posisi -> management tiap manageMinutes (screener off);
  // tidak ada posisi -> screener tiap cycleMinutes.
  const loop = async () => {
    await tick();
    let delayMin = cfg.cycleMinutes;
    try { if (loadState(cfg).position) delayMin = cfg.manageMinutes; } catch { /* pakai siklus screener */ }
    setTimeout(loop, delayMin * 60_000);
  };
  loop();
}

module.exports = { run, cycle, screen, dayPnlUsd, log, createDashboardServer, dashboardStatus, emergencyCooldowns, cooldownFor, manualClose };
