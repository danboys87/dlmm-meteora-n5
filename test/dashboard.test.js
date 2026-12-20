'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../src/config');
const { createDashboardServer, emergencyCooldowns, cooldownFor } = require('../src/bot');
const { resolveFeeTvl, effectiveConfig, settingsPath } = require('../src/settings');

function tmpCfg(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dlmm-n5-'));
  return loadConfig({ DATA_DIR: dataDir, ...env });
}
async function withServer(cfg, fn) {
  const server = createDashboardServer(cfg, { lastCycle: null }, { csrfToken: 'test-csrf' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
const basic = (password) => 'Basic ' + Buffer.from(`admin:${password}`).toString('base64');
function postFee(base, value, headers = {}) {
  return fetch(`${base}/settings/fee-tvl`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...headers },
    body: new URLSearchParams({ feeTvl30mPct: String(value), csrf: 'test-csrf' }),
  });
}

test('tanpa DASHBOARD_PASSWORD: dashboard baca saja, POST ditolak 403', async () => {
  const cfg = tmpCfg({ FEE_TVL_30M_PCT: '0.5' });
  await withServer(cfg, async (base) => {
    const page = await (await fetch(base + '/')).text();
    assert.match(page, /0,5% \(aktif\)/);
    assert.match(page, /Perubahan dinonaktifkan/);
    const res = await postFee(base, 0.3);
    assert.equal(res.status, 403);
    assert.equal(fs.existsSync(settingsPath(cfg)), false);
    assert.deepEqual(resolveFeeTvl(cfg), { feeTvl30mPct: 0.5, source: 'env' });
  });
});

test('dengan password: auth wajib, preset tersimpan persisten dan override env', async () => {
  const cfg = tmpCfg({ FEE_TVL_30M_PCT: '0.5', DASHBOARD_PASSWORD: 'rahasia' });
  await withServer(cfg, async (base) => {
    assert.equal((await fetch(base + '/')).status, 401);
    assert.equal((await postFee(base, 1)).status, 401);

    const auth = { authorization: basic('rahasia') };
    const page = await (await fetch(base + '/', { headers: auth })).text();
    assert.match(page, /Fee\/TVL 30m/);
    assert.doesNotMatch(page, /Perubahan dinonaktifkan/);

    // Preset tidak valid dan CSRF salah ditolak.
    assert.equal((await postFee(base, 0.7, auth)).status, 400);
    const badCsrf = await fetch(`${base}/settings/fee-tvl`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...auth },
      body: new URLSearchParams({ feeTvl30mPct: '1', csrf: 'salah' }),
    });
    assert.equal(badCsrf.status, 403);

    const res = await postFee(base, 1, auth);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true, feeTvl30mPct: 1, source: 'dashboard', appliesFrom: 'next-cycle',
    });

    const status = await (await fetch(base + '/api/status', { headers: auth })).json();
    assert.equal(status.feeTvl30mPct, 1);
    assert.equal(status.feeTvlSource, 'dashboard');
    assert.equal(status.feeTvlChangeEnabled, true);
  });

  // Simulasi restart: config baru dari env yang sama tetap memakai pilihan dashboard.
  const restarted = loadConfig({ DATA_DIR: cfg.dataDir, FEE_TVL_30M_PCT: '0.3', DASHBOARD_PASSWORD: 'rahasia' });
  assert.deepEqual(resolveFeeTvl(restarted), { feeTvl30mPct: 1, source: 'dashboard' });
  assert.equal(effectiveConfig(restarted).feeTvl30mPct, 1);
});

test('settings.json rusak/preset tidak valid jatuh kembali ke env', () => {
  const cfg = tmpCfg({ FEE_TVL_30M_PCT: '0.3' });
  fs.writeFileSync(settingsPath(cfg), '{"feeTvl30mPct":0.7}');
  assert.deepEqual(resolveFeeTvl(cfg), { feeTvl30mPct: 0.3, source: 'env' });
  fs.writeFileSync(settingsPath(cfg), 'bukan json');
  assert.deepEqual(resolveFeeTvl(cfg), { feeTvl30mPct: 0.3, source: 'env' });
});


test('cooldown emergency 48 jam memblokir pair yang sama', () => {
  const cfg = tmpCfg();
  assert.equal(cfg.emergencyCooldownHours, 48);
  const now = Date.parse('2026-12-16T14:00:00Z');
  const state = { history: [
    { name: 'BROK-SOL', pool: 'poolA', reason: 'emergency stop -30%', closedAt: '2026-12-16T10:00:00Z' },
    { name: 'NOVA-SOL', pool: 'poolB', reason: 'out of range atas >= 60 menit', closedAt: '2026-12-16T11:00:00Z' },
    { name: 'LAMA-SOL', pool: 'poolC', reason: 'emergency stop -30%', closedAt: '2026-12-13T10:00:00Z' },
  ] };
  const cds = emergencyCooldowns(cfg, state, now);
  assert.equal(cds.length, 1);
  assert.equal(cds[0].name, 'BROK-SOL');
  // Pool lain dengan pair sama ikut terblokir; pair lain bebas.
  assert.ok(cooldownFor({ name: 'BROK-SOL', address: 'poolLain' }, cds));
  assert.ok(cooldownFor({ name: 'LAIN-SOL', address: 'poolA' }, cds));
  assert.equal(cooldownFor({ name: 'NOVA-SOL', address: 'poolB' }, cds), null);
  // Setelah 48 jam lewat, cooldown habis.
  assert.equal(emergencyCooldowns(cfg, state, now + 49 * 3600_000).length, 0);
});


test('kartu posisi menampilkan PnL floating dan tombol close manual berfungsi', async () => {
  const cfg = tmpCfg({ DASHBOARD_PASSWORD: 'rahasia' });
  fs.writeFileSync(path.join(cfg.dataDir, 'state.json'), JSON.stringify({
    position: { name: 'BROK-SOL', pool: 'poolA', modalUsd: 100.08, feeAccruedUsd: 0.08,
      reshapeCount: 1, openedAtMs: Date.now(), entryPrice: 0.001, lastPrice: 0.00095,
      lastPnlUsd: -1.23, lastPnlPct: -1.23 },
    history: [], closedPnlUsd: 0,
  }));
  let closed = 0;
  const server = createDashboardServer(cfg,
    { lastCycle: null, closePosition: async () => { closed += 1; return { ok: true, detail: 'posisi BROK-SOL ditutup manual' }; } },
    { csrfToken: 'test-csrf' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: basic('rahasia') };
  try {
    const html = await (await fetch(base + '/', { headers: auth })).text();
    assert.match(html, /PnL floating/);
    assert.match(html, /-\$1\.23/);
    assert.match(html, /Tutup Posisi Manual/);
    const bad = await fetch(base + '/position/close', { method: 'POST', headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: 'salah' }) });
    assert.equal(bad.status, 403);
    assert.equal(closed, 0);
    const res = await fetch(base + '/position/close', { method: 'POST', headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams({ csrf: 'test-csrf' }) });
    assert.equal(res.status, 200);
    assert.equal(closed, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Fee/TVL dan emergency -20/-30 tampil di tab Strategi, bukan Dashboard', async () => {
  const cfg = tmpCfg({ EMERGENCY_DROP_PCT: '30', DASHBOARD_PASSWORD: 'rahasia' });
  const { resolveEmergency } = require('../src/settings');
  await withServer(cfg, async (base) => {
    const auth = { authorization: basic('rahasia') };
    const page = await (await fetch(base + '/', { headers: auth })).text();
    const dash = page.split('id="tab-dashboard"')[1].split('id="tab-screener"')[0];
    const strat = page.split('id="tab-strategi"')[1];
    assert.doesNotMatch(dash, /Fee\/TVL 30m/);
    assert.match(strat, /Fee\/TVL 30m/);
    assert.match(strat, /Emergency stop/);
    assert.match(strat, /-20%/);
    assert.match(strat, /-30% \(aktif\)/);
    // Pilihan dashboard mengoverride env 30 dan persisten.
    const res = await fetch(`${base}/settings/emergency`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...auth },
      body: new URLSearchParams({ emergencyDropPct: '20', csrf: 'test-csrf' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(resolveEmergency(cfg), { emergencyDropPct: 20, source: 'dashboard' });
    assert.equal(effectiveConfig(cfg).emergencyDropPct, 20);
    // Menyimpan Fee/TVL tidak menghapus pilihan emergency, dan sebaliknya.
    assert.equal((await postFee(base, 0.5, auth)).status, 200);
    assert.deepEqual(resolveEmergency(cfg), { emergencyDropPct: 20, source: 'dashboard' });
    assert.deepEqual(resolveFeeTvl(cfg), { feeTvl30mPct: 0.5, source: 'dashboard' });
    const bad = await fetch(`${base}/settings/emergency`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...auth },
      body: new URLSearchParams({ emergencyDropPct: '25', csrf: 'test-csrf' }),
    });
    assert.equal(bad.status, 400);
  });
});
