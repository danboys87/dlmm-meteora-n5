'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../src/config');
const { createDashboardServer } = require('../src/bot');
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
    assert.match(page, /Ambang Fee\/TVL 30m/);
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
