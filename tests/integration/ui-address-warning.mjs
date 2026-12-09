// The address warning, through a real browser and over HTTP. On an installed computer the Installer's helper writes the
// computer's address and Codename: Kaiju's port into config/helper.json; Codename: Kaiju remembers the address a player
// last reached its add-on at. When the computer's address changes, the TV's link points to nothing: the Status page and
// the Install page say so and show the new link, until a player reaches Codename: Kaiju at the new address. The real
// Codename: Kaiju server is started as on a real computer, the helper's file written by the test while Codename: Kaiju
// runs, as the helper writes it at its own pace, and Codename: Kaiju restarted with its config folder kept. A player is
// an HTTP client sending the Host header a TV sends when it reached Codename: Kaiju at that address (the sandbox has
// loopback only).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { chromium } from 'playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-ADDRESS-WARNING-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's file (config/helper.json) written by the test, as the Installer's helper writes it",
    "A player: add-on requests with the Host header a TV sends at the address it reached Codename: Kaiju at"],
  results: [],
};

let failed = false;
const check = async (id, fn) => {
  const started = Date.now();
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

/** GET a path with a chosen Host header, as a player or browser that reached Codename: Kaiju at that address sends. */
const getWithHost = (base, path, host, token) => new Promise((resolve, reject) => {
  const u = new URL(base + path);
  const headers = { Host: host, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, headers }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('error', reject);
  req.end();
});

const helperFile = root + '/config/helper.json';
const writeHelperFile = (facts) => fs.writeFileSync(helperFile, JSON.stringify(facts, null, 2) + '\n');
const WARNING = "This computer's address changed";

let world, browser;
try {
  fs.rmSync(helperFile, { force: true });
  // Set up already: the provider and indexer of the world's config, and a TMDB key, so the Install page is open.
  world = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } }, selfAliases: ['http://192.168.1.21:1338'] });
  const { manifestKey, token } = await world.setupUser();
  const port = () => new URL(world.base).port;
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const link = (base) => `http://${base}/stremio/${manifestKey}/manifest.json`;
  /** A player adds or opens the add-on at `host` (the manifest), or asks it for a film's streams (a list). */
  const playerReaches = async (host, what = 'manifest') => {
    const path = what === 'manifest' ? `/stremio/${manifestKey}/manifest.json` : `/stremio/${manifestKey}/stream/movie/tt0000001.json`;
    const r = await getWithHost(world.base, path, host);
    assert.equal(r.status, 200, r.body.slice(0, 500));
  };
  const open = async (path, title) => {
    await page.goto(`http://localhost:${port()}${path}`);
    await page.locator('main h1').filter({ hasText: title }).waitFor();
  };
  /** Both pages warn: the address the TV uses, and the new link to add on the TV. */
  const bothWarn = async (tvUses, newBase) => {
    await open('/status', 'Status');
    const onStatus = page.getByRole('region', { name: "The TV's link" });
    await onStatus.getByText(WARNING).waitFor();
    await onStatus.getByText(`The TV still opens Codename: Kaiju at http://${tvUses}`).waitFor();
    assert.equal(await onStatus.getByRole('textbox', { name: 'New manifest link' }).inputValue(), link(newBase));
    await open('/install', 'Install');
    const onInstall = page.getByRole('main');
    await onInstall.getByText(WARNING).waitFor();
    await onInstall.getByText(`The TV still opens Codename: Kaiju at http://${tvUses}`).waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'Manifest link' }).inputValue(), link(newBase));
  };
  /** Neither page warns (each page loaded in full first). */
  const neitherWarns = async () => {
    await open('/status', 'Status');
    await page.getByText('Clear cache').waitFor();
    await page.getByRole('heading', { name: 'Connections' }).waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByText(WARNING).count(), 0, 'the Status page warns');
    await open('/install', 'Install');
    await page.getByRole('textbox', { name: 'Manifest link' }).or(page.getByLabel("This machine's address", { exact: true })).first().waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByText(WARNING).count(), 0, 'the Install page warns');
  };

  await check('no warning before any player has used Codename: Kaiju, with the helper\'s address', async () => {
    writeHelperFile({ desktopSleepsWhenPluggedIn: false, address: '192.168.1.20', port: 1338 });
    await neitherWarns();
  });

  await check('a player reaches the add-on at the helper\'s address: no warning', async () => {
    await playerReaches('192.168.1.20:1338');
    await neitherWarns();
  });

  await check('the helper\'s address changes: both pages warn and show the new link', async () => {
    writeHelperFile({ desktopSleepsWhenPluggedIn: false, address: '192.168.1.30', port: 1338 });
    await bothWarn('192.168.1.20:1338', '192.168.1.30:1338');
  });

  await check('a player on the computer itself (localhost) is not the TV: the warning stays', async () => {
    await playerReaches(`localhost:${port()}`);
    await playerReaches(`127.0.0.1:${port()}`);
    await bothWarn('192.168.1.20:1338', '192.168.1.30:1338');
  });

  await check('Codename: Kaiju restarted with its config folder kept still warns: the address the TV used is kept in its settings', async () => {
    await world.restart();
    await bothWarn('192.168.1.20:1338', '192.168.1.30:1338');
  });

  await check('a player reaches Codename: Kaiju at the new address (a list): the warning is gone', async () => {
    await playerReaches('192.168.1.30:1338', 'list');
    await neitherWarns();
  });

  await check('without the helper\'s file there is no warning, whatever address the TV used', async () => {
    await playerReaches('192.168.1.40:1338');
    fs.rmSync(helperFile, { force: true });
    await neitherWarns();
  });

  await check('an address saved by hand on the Install page is compared the same way', async () => {
    writeHelperFile({ address: '192.168.1.40', port: 1338 });
    await neitherWarns();
    const saved = await fetch(world.base + '/api/install/address', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ address: 'http://192.168.1.21:1338' }) });
    assert.equal(saved.status, 200, await saved.text());
    await bothWarn('192.168.1.40:1338', '192.168.1.21:1338');
    await playerReaches('192.168.1.21:1338');
    await neitherWarns();
  });

  await ctx.close();
  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
  fs.rmSync(helperFile, { force: true });
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
