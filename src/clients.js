'use strict';
// Klien API publik: Meteora datapi, RugCheck, DexScreener/GeckoTerminal (pump), harga SOL.

async function getJSON(url, { timeoutMs = 15000 } = {}, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (i + 1 < tries) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

// Universe screener: 100 pool TVL >= ambang dengan Fee/TVL 30m tertinggi,
// supaya tab Screener menampilkan kandidat teratas beserta alasan gagalnya
// (bukan hanya pool yang sudah lolos ambang Fee/TVL). Filter lengkap tetap
// diterapkan lokal di strategy.basicFilterReasons.
async function fetchUniverse(cfg) {
  const u = new URL('https://dlmm.datapi.meteora.ag/pools');
  u.searchParams.set('page', 1);
  u.searchParams.set('page_size', 100);
  u.searchParams.set('sort_by', 'fee_tvl_ratio_30m:desc');
  u.searchParams.set('filter_by', `tvl>=${cfg.minTvlUsd}`);
  const j = await getJSON(u.toString(), { timeoutMs: 20000 });
  if (!Array.isArray(j.data)) throw new Error('respons Meteora pools tidak valid');
  return j.data.filter((p) => p.address);
}

async function fetchPool(address) {
  return getJSON(`https://dlmm.datapi.meteora.ag/pools/${address}`, {}, 3);
}

const rugCache = new Map();
async function fetchRugCheck(mint) {
  const hit = rugCache.get(mint);
  if (hit && Date.now() - hit.t < 30 * 60_000) return hit.report;
  let report;
  try {
    report = await getJSON(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`, { timeoutMs: 15000 });
  } catch (e) {
    report = { error: e.message };
  }
  rugCache.set(mint, { t: Date.now(), report });
  return report;
}

async function pumpChanges(poolAddress) {
  // DexScreener dulu (h1+h24 sekali jalan), fallback GeckoTerminal OHLCV.
  try {
    const j = await getJSON(`https://api.dexscreener.com/latest/dex/pairs/solana/${poolAddress}`, { timeoutMs: 10000 });
    const pair = j?.pair || j?.pairs?.[0];
    const h1 = pair?.priceChange?.h1;
    const h24 = pair?.priceChange?.h24;
    if (h1 != null && h24 != null) return { pump1h: +h1 / 100, pump24h: +h24 / 100 };
  } catch { /* lanjut fallback */ }
  const out = { pump1h: null, pump24h: null };
  try {
    const j = await getJSON(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${poolAddress}/ohlcv/minute?aggregate=1&limit=90&currency=token`, { timeoutMs: 10000 });
    const l = j?.data?.attributes?.ohlcv_list || [];
    if (l.length) {
      const old = l.find((x) => x[0] <= l[0][0] - 3600);
      if (old && old[4] > 0) out.pump1h = l[0][4] / old[4] - 1;
    }
  } catch { /* biarkan null = fail-closed */ }
  try {
    const j = await getJSON(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${poolAddress}/ohlcv/hour?aggregate=1&limit=26&currency=token`, { timeoutMs: 10000 });
    const l = j?.data?.attributes?.ohlcv_list || [];
    if (l.length) {
      const old = l.find((x) => x[0] <= l[0][0] - 86400);
      if (old && old[4] > 0) out.pump24h = l[0][4] / old[4] - 1;
    }
  } catch { /* biarkan null */ }
  return out;
}

async function solUsdPrice() {
  try {
    const j = await getJSON('https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT', { timeoutMs: 8000 });
    const p = Number(j.price);
    if (p > 0) return p;
  } catch { /* fallback */ }
  const j = await getJSON('https://api.dexscreener.com/latest/dex/search?q=SOL%20USDC', { timeoutMs: 8000 });
  const pair = (j.pairs || []).find((x) => x.chainId === 'solana' && x.baseToken?.symbol === 'SOL');
  const p = Number(pair?.priceUsd);
  if (!(p > 0)) throw new Error('harga SOL tidak tersedia');
  return p;
}

module.exports = { getJSON, fetchUniverse, fetchPool, fetchRugCheck, pumpChanges, solUsdPrice };
