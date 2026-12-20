'use strict';
// Logika murni strategi N5 (selaras Space dlmm-meteora). Tanpa I/O agar mudah dites.

const SOL_MINT = 'So11111111111111111111111111111111111111112';

function feeTvl30m(pool) {
  const v = pool?.fee_tvl_ratio?.['30m'];
  return v != null && Number.isFinite(+v) ? +v : null;
}
function poolAgeHours(pool, nowMs = Date.now()) {
  const t = Number(pool?.created_at) || 0;
  if (!t) return null;
  const sec = t > 1e12 ? t / 1000 : t;
  return Math.max(0, (nowMs / 1000 - sec) / 3600);
}

// Filter dasar dari data datapi (belum termasuk pump & RugCheck yang butuh fetch lain).
// Mengembalikan daftar alasan gagal; kosong = lolos filter dasar.
function basicFilterReasons(pool, cfg, nowMs = Date.now()) {
  const reasons = [];
  if (!pool || pool.is_blacklisted) reasons.push('blacklisted');
  if (pool?.token_y?.address !== SOL_MINT) reasons.push('quote bukan SOL');
  const ft = feeTvl30m(pool);
  if (ft == null) reasons.push('fee/TVL 30m tidak ada');
  else if (ft < cfg.feeTvl30mPct) reasons.push(`fee/TVL 30m ${ft.toFixed(2)}% < ${cfg.feeTvl30mPct}%`);
  const tvl = Number(pool?.tvl) || 0;
  if (tvl < cfg.minTvlUsd) reasons.push(`TVL $${tvl.toFixed(0)} < $${cfg.minTvlUsd}`);
  const ageH = poolAgeHours(pool, nowMs);
  if (ageH == null || ageH < cfg.minPoolAgeH) reasons.push(`umur pool ${ageH == null ? '?' : ageH.toFixed(1)}j < ${cfg.minPoolAgeH}j`);
  const bs = Number(pool?.pool_config?.bin_step);
  if (!Number.isFinite(bs) || bs < cfg.minBinStep || bs > cfg.maxBinStep) {
    reasons.push(`bin step ${bs} di luar ${cfg.minBinStep}-${cfg.maxBinStep}`);
  }
  const vol1h = Number(pool?.volume?.['1h']);
  const vol24h = Number(pool?.volume?.['24h']);
  if (!Number.isFinite(vol1h) || !Number.isFinite(vol24h) || vol24h <= 0) reasons.push('volume tidak ada');
  else if (vol1h > cfg.maxVol1hOf24h * vol24h) reasons.push(`volume 1j ${(100 * vol1h / vol24h).toFixed(0)}% dari 24j > ${cfg.maxVol1hOf24h * 100}%`);
  return reasons;
}

function pumpReasons(pump1h, pump24h, cfg) {
  const reasons = [];
  if (pump1h == null || !Number.isFinite(pump1h)) reasons.push('pump 1j tidak diketahui');
  else if (pump1h * 100 > cfg.maxPump1hPct) reasons.push(`pump 1j +${(pump1h * 100).toFixed(1)}% > +${cfg.maxPump1hPct}%`);
  if (pump24h == null || !Number.isFinite(pump24h)) reasons.push('pump 24j tidak diketahui');
  else if (pump24h * 100 > cfg.maxPump24hPct) reasons.push(`pump 24j +${(pump24h * 100).toFixed(1)}% > +${cfg.maxPump24hPct}%`);
  return reasons;
}

// Evaluasi laporan RugCheck: mint/freeze revoked, tanpa risiko danger, skor < batas,
// top-10 holder <= batas, dev/creator <= batas. Fail-closed bila data tidak ada.
function rugcheckReasons(report, cfg) {
  if (!report || typeof report !== 'object' || report.error) return ['rugcheck gagal/tidak ada'];
  const reasons = [];
  if (report.rugged === true) reasons.push('rugcheck rugged=true');
  const mintAuth = 'mintAuthority' in report ? report.mintAuthority : report.token?.mintAuthority;
  const freezeAuth = 'freezeAuthority' in report ? report.freezeAuthority : report.token?.freezeAuthority;
  if (mintAuth === undefined) reasons.push('mint authority tidak diketahui');
  else if (mintAuth) reasons.push('mint authority masih aktif');
  if (freezeAuth === undefined) reasons.push('freeze authority tidak diketahui');
  else if (freezeAuth) reasons.push('freeze authority masih aktif');
  const danger = (Array.isArray(report.risks) ? report.risks : [])
    .filter((r) => String(r?.level || '').toLowerCase() === 'danger');
  if (danger.length) reasons.push(`rugcheck danger: ${danger.map((r) => r.name || 'risk').join(', ')}`);
  const score = report.score_normalised ?? report.scoreNormalized;
  if (score != null && Number.isFinite(+score) && +score >= cfg.maxRugcheckScore) {
    reasons.push(`rugcheck skor ${score} >= ${cfg.maxRugcheckScore}`);
  }
  const holders = report.topHolders || report.top_holders;
  if (!Array.isArray(holders) || !holders.length) {
    reasons.push('data holder tidak ada');
    return reasons;
  }
  const lpSet = new Set();
  for (const m of report.markets || []) {
    for (const k of ['pubkey', 'liquidity_a_account', 'liquidity_b_account', 'mint_lp_account']) {
      if (m?.[k]) lpSet.add(m[k]);
    }
  }
  const known = report.knownAccounts || {};
  const isLp = (h) => lpSet.has(h?.address) || lpSet.has(h?.owner)
    || /lp|pool|vault|amm|clmm|dlmm|program|raydium|meteora|orca|pumpswap/i.test(
      `${known[h?.address]?.name || ''} ${known[h?.owner]?.name || ''} ${known[h?.address]?.type || ''}`);
  const asPct = holders.some((h) => +h.pct > 1);
  const frac = (h) => (asPct ? (+h.pct || 0) / 100 : (+h.pct || 0));
  const included = holders.filter((h) => !isLp(h));
  const top10 = included.slice(0, 10).reduce((s, h) => s + frac(h), 0);
  if (top10 > cfg.maxTop10Hold) reasons.push(`top-10 holder ${(top10 * 100).toFixed(1)}% > ${cfg.maxTop10Hold * 100}%`);
  const creator = report.creator || report.tokenMeta?.updateAuthority;
  if (creator) {
    const hit = holders.find((h) => h.address === creator || h.owner === creator);
    const dev = hit ? frac(hit) : 0;
    if (dev > cfg.maxDevHold) reasons.push(`dev/creator ${(dev * 100).toFixed(1)}% > ${cfg.maxDevHold * 100}%`);
  }
  return reasons;
}

// Ukuran posisi: modal/ekuitas, dibatasi maks % TVL pool.
function positionSizeUsd(equityUsd, poolTvlUsd, cfg) {
  const cap = cfg.maxPoolTvlFrac * (Number(poolTvlUsd) || 0);
  return Math.max(0, Math.min(equityUsd, cap));
}

// Jumlah bin ke bawah agar range mencapai sekitar -rangeDownPct%.
function binsBelowFor(binStep, rangeDownPct) {
  const step = 1 + binStep / 10000;
  const target = 1 - rangeDownPct / 100;
  return Math.max(1, Math.ceil(Math.log(target) / Math.log(1 / step)));
}
function binPriceFactor(binStep, bins) {
  return Math.pow(1 + binStep / 10000, bins);
}
// Perkiraan active bin relatif terhadap entry dari perubahan harga.
function binsMoved(binStep, entryPrice, price) {
  if (!(entryPrice > 0) || !(price > 0)) return 0;
  return Math.round(Math.log(price / entryPrice) / Math.log(1 + binStep / 10000));
}

// Estimasi PnL paper: fee terkumpul - kerugian nilai token (IL sederhana).
function estimateIlUsd(pos, price) {
  if (!(price > 0) || price >= pos.entryPrice) return 0;
  const filled = Math.min(1, Math.log(pos.entryPrice / price) / Math.log(pos.entryPrice / pos.rangeLow));
  const avgBuy = Math.sqrt(pos.entryPrice * Math.max(price, pos.rangeLow));
  return filled * pos.modalUsd * Math.max(0, 1 - price / avgBuy);
}
function estimatePnl(pos, price) {
  const il = estimateIlUsd(pos, price);
  // Fee total = yang sudah di-compound saat reshape + fee segmen berjalan.
  const pnlUsd = (pos.compoundedFeeUsd || 0) + (pos.feeAccruedUsd || 0) - il;
  return { pnlUsd, pnlPct: pos.modalUsd > 0 ? (pnlUsd / pos.modalUsd) * 100 : 0, ilUsd: il };
}

// Keputusan management satu posisi. Mengembalikan {action, reason}:
// action: 'hold' | 'reshape' | 'close'
function manageDecision(pos, snap, cfg, nowMs = Date.now()) {
  const price = snap.price;
  const { pnlPct } = estimatePnl(pos, price);
  if (price <= pos.entryPrice * (1 - cfg.emergencyDropPct / 100)) {
    return { action: 'close', reason: `emergency stop -${cfg.emergencyDropPct}%` };
  }
  if (pnlPct >= cfg.tpPnlPct) return { action: 'close', reason: `TP +${cfg.tpPnlPct}%` };
  if (nowMs - pos.openedAtMs >= cfg.maxHoldHours * 3600_000) {
    return { action: 'close', reason: `maks hold ${cfg.maxHoldHours} jam` };
  }
  if (price > pos.rangeHigh) {
    if (pos.oorAboveSinceMs && nowMs - pos.oorAboveSinceMs >= cfg.oorAboveMinutes * 60_000) {
      return { action: 'close', reason: `out of range atas >= ${cfg.oorAboveMinutes} menit` };
    }
    return { action: 'hold', reason: 'out of range atas, menunggu timer' };
  }
  const moved = binsMoved(pos.binStep, pos.entryPrice, price);
  const anchor = pos.lastReshapeBinOffset || 0;
  if (moved <= anchor - cfg.reshapeBins) {
    if ((pos.reshapeCount || 0) >= (cfg.maxReshapes ?? 3)) {
      return { action: 'hold', reason: `reshape maks ${cfg.maxReshapes ?? 3}x tercapai, range dibiarkan` };
    }
    return { action: 'reshape', reason: `active bin turun ${anchor - moved} bin`, binOffset: moved };
  }
  return { action: 'hold', reason: 'dalam range' };
}

module.exports = {
  SOL_MINT, feeTvl30m, poolAgeHours, basicFilterReasons, pumpReasons,
  rugcheckReasons, positionSizeUsd, binsBelowFor, binPriceFactor,
  binsMoved, estimateIlUsd, estimatePnl, manageDecision,
};
