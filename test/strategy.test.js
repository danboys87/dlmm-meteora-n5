'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { loadConfig } = require('../src/config');
const s = require('../src/strategy');

const cfg = loadConfig({});
const now = Date.now();
function goodPool(over = {}) {
  return {
    address: 'Pool111', name: 'TOK-SOL', is_blacklisted: false,
    token_x: { address: 'Mint111' },
    token_y: { address: s.SOL_MINT, symbol: 'SOL' },
    fee_tvl_ratio: { '30m': 1.2 }, fees: { '30m': 120 },
    tvl: 30000, volume: { '1h': 5000, '24h': 50000 },
    pool_config: { bin_step: 100 },
    created_at: Math.floor(now / 1000) - 48 * 3600,
    current_price: 0.001,
    ...over,
  };
}

test('config default: dry-run, modal 100, Fee/TVL 1', () => {
  assert.equal(cfg.liveTrading, false);
  assert.equal(cfg.capitalUsd, 100);
  assert.equal(cfg.feeTvl30mPct, 1);
});
test('config menolak preset Fee/TVL di luar 0.3/0.5/1', () => {
  assert.throws(() => loadConfig({ FEE_TVL_30M_PCT: '0.7' }), /preset/);
  assert.equal(loadConfig({ FEE_TVL_30M_PCT: '0.3' }).feeTvl30mPct, 0.3);
  assert.equal(loadConfig({ FEE_TVL_30M_PCT: '1' }).feeTvl30mPct, 1);
});
test('live tanpa private key ditolak', () => {
  assert.throws(() => loadConfig({ LIVE_TRADING: 'true' }), /WALLET_PRIVATE_KEY/);
});
test('filter dasar: pool bagus lolos', () => {
  assert.deepEqual(s.basicFilterReasons(goodPool(), cfg, now), []);
});
test('filter dasar: fee/TVL di bawah ambang gagal, lolos di preset 0.3', () => {
  const p = goodPool({ fee_tvl_ratio: { '30m': 0.4 } });
  assert.ok(s.basicFilterReasons(p, cfg, now).some((r) => r.includes('fee/TVL')));
  const cfg03 = loadConfig({ FEE_TVL_30M_PCT: '0.3' });
  assert.deepEqual(s.basicFilterReasons(p, cfg03, now), []);
});
test('filter dasar: umur, TVL, bin step, volume spike, quote bukan SOL', () => {
  assert.ok(s.basicFilterReasons(goodPool({ created_at: Math.floor(now / 1000) - 3600 }), cfg, now).length);
  assert.ok(s.basicFilterReasons(goodPool({ tvl: 5000 }), cfg, now).length);
  assert.ok(s.basicFilterReasons(goodPool({ pool_config: { bin_step: 50 } }), cfg, now).length);
  assert.ok(s.basicFilterReasons(goodPool({ volume: { '1h': 40000, '24h': 50000 } }), cfg, now).length);
  assert.ok(s.basicFilterReasons(goodPool({ token_y: { address: 'USDCmint' } }), cfg, now).length);
});
test('pump: batas 1j +15% dan 24j +50%, data hilang fail-closed', () => {
  assert.deepEqual(s.pumpReasons(0.10, 0.40, cfg), []);
  assert.ok(s.pumpReasons(0.20, 0.40, cfg).length);
  assert.ok(s.pumpReasons(0.10, 0.60, cfg).length);
  assert.ok(s.pumpReasons(null, 0.40, cfg).length);
});
function goodReport(over = {}) {
  return {
    mintAuthority: null, freezeAuthority: null, risks: [], score_normalised: 10,
    creator: 'Dev111',
    topHolders: [
      { address: 'LpAcct', owner: 'LpOwner', pct: 60 },
      ...Array.from({ length: 10 }, (_, i) => ({ address: `H${i}`, owner: `H${i}`, pct: 2 })),
      { address: 'Dev111', owner: 'Dev111', pct: 1 },
    ],
    markets: [{ pubkey: 'Pool111', liquidity_a_account: 'LpAcct' }],
    knownAccounts: {},
    ...over,
  };
}
test('rugcheck: laporan bersih lolos (LP dikecualikan dari top-10)', () => {
  assert.deepEqual(s.rugcheckReasons(goodReport(), cfg), []);
});
test('rugcheck: authority aktif, danger, skor tinggi, top10/dev berlebih gagal', () => {
  assert.ok(s.rugcheckReasons(goodReport({ mintAuthority: 'X' }), cfg).length);
  assert.ok(s.rugcheckReasons(goodReport({ risks: [{ level: 'danger', name: 'x' }] }), cfg).length);
  assert.ok(s.rugcheckReasons(goodReport({ score_normalised: 60 }), cfg).length);
  const concentrated = goodReport({
    topHolders: [{ address: 'Whale', owner: 'Whale', pct: 40 }],
  });
  assert.ok(s.rugcheckReasons(concentrated, cfg).some((r) => r.includes('top-10')));
  const devHeavy = goodReport({
    topHolders: [{ address: 'Dev111', owner: 'Dev111', pct: 15 }],
  });
  assert.ok(s.rugcheckReasons(devHeavy, cfg).some((r) => r.includes('dev')));
  assert.ok(s.rugcheckReasons({ error: 'down' }, cfg).length);
});
test('sizing: dibatasi 5% TVL pool', () => {
  assert.equal(s.positionSizeUsd(100, 10000, cfg), 100); // cap $500
  assert.equal(s.positionSizeUsd(100, 1000, cfg), 50); // cap $50
});
test('binsBelow mencapai sekitar -50%', () => {
  for (const step of [100, 160, 200, 400]) {
    const n = s.binsBelowFor(step, 50);
    const f = s.binPriceFactor(step, -n);
    assert.ok(f <= 0.5 && f > 0.48, `step ${step}: ${n} bin -> ${f}`);
  }
});
function pos(over = {}) {
  return {
    binStep: 100, entryPrice: 100, rangeLow: 50, rangeHigh: 105,
    modalUsd: 100, feeAccruedUsd: 0, lastReshapeBinOffset: 0,
    oorAboveSinceMs: null, openedAtMs: now, ...over,
  };
}
test('management: emergency -20%, TP +20%, maks hold 12j', () => {
  assert.equal(cfg.emergencyDropPct, 20);
  assert.equal(s.manageDecision(pos(), { price: 79 }, cfg, now).action, 'close');
  assert.notEqual(s.manageDecision(pos(), { price: 81 }, cfg, now).reason, 'emergency stop -20%');
  assert.equal(s.manageDecision(pos({ feeAccruedUsd: 25 }), { price: 100 }, cfg, now).action, 'close');
  assert.equal(s.manageDecision(pos({ openedAtMs: now - 13 * 3600_000 }), { price: 100 }, cfg, now).action, 'close');
});
test('management: reshape tiap turun 5 bin, maks 3x', () => {
  const p5 = 100 * s.binPriceFactor(100, -5);
  const d = s.manageDecision(pos(), { price: p5 }, cfg, now);
  assert.equal(d.action, 'reshape');
  // reshape ke-3 masih boleh, sesudah 3x tidak reshape lagi
  const pMany = 100 * s.binPriceFactor(100, -20);
  const d2 = s.manageDecision(pos({ lastReshapeBinOffset: -15, reshapeCount: 2 }), { price: pMany }, cfg, now);
  assert.equal(d2.action, 'reshape');
  assert.equal(cfg.maxReshapes, 3);
  const d3 = s.manageDecision(pos({ lastReshapeBinOffset: -15, reshapeCount: 3 }), { price: pMany }, cfg, now);
  assert.equal(d3.action, 'hold');
  const p4 = 100 * s.binPriceFactor(100, -4);
  assert.equal(s.manageDecision(pos(), { price: p4 }, cfg, now).action, 'hold');
});
test('management: OOR atas close setelah 1 jam', () => {
  const p = pos({ oorAboveSinceMs: now - 61 * 60_000 });
  assert.equal(s.manageDecision(p, { price: 110 }, cfg, now).action, 'close');
  const p2 = pos({ oorAboveSinceMs: now - 30 * 60_000 });
  assert.equal(s.manageDecision(p2, { price: 110 }, cfg, now).action, 'hold');
});
test('PnL estimasi: fee dikurangi IL', () => {
  const { pnlUsd } = s.estimatePnl(pos({ feeAccruedUsd: 10 }), 80);
  assert.ok(pnlUsd < 10 && pnlUsd > -20);
  assert.equal(s.estimatePnl(pos({ feeAccruedUsd: 10 }), 110).pnlUsd, 10);
});

test('PnL memasukkan fee ter-compound dari reshape', () => {
  const pos = { entryPrice: 1, rangeLow: 0.5, modalUsd: 105, feeAccruedUsd: 1, compoundedFeeUsd: 5 };
  const { pnlUsd } = s.estimatePnl(pos, 1);
  assert.equal(pnlUsd, 6);
});
