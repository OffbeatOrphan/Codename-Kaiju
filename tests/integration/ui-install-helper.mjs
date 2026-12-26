// The Install page with the Installer's helper, through a real browser and the manifest link over HTTP. On an
// installed computer the helper, outside Docker, writes the computer's address and Codename: Kaiju's port into
// config/helper.json; Codename: Kaiju in its container builds the TV's link from them, with nothing typed. The real
// Codename: Kaiju server is started as on a real computer: first with no helper's file (development and the tests' copies:
// as today), then the file written by the test while Codename: Kaiju runs, as the helper writes it at its own pace, then
// Codename: Kaiju restarted with its config folder kept. The sandbox has loopback only, so Codename: Kaiju itself can
// tell no network address.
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
  id: 'INT-UI-INSTALL-HELPER-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's file (config/helper.json) written by the test, as the Installer's helper writes it"],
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

/** GET a path with a chosen Host header, as a browser that reached Codename: Kaiju at that address sends. */
const getWithHost = (base, path, host, token) => new Promise((resolve, reject) => {
  const u = new URL(base + path);
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Host: host, Authorization: `Bearer ${token}` } }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => resolve({ status: res.statusCode, body, json: JSON.parse(body) }));
  });
  req.on('error', reject);
  req.end();
});

const helperFile = root + '/config/helper.json';
/** The helper's file as the Installer writes it: the desktop's sleep fact and the computer's address. */
const writeHelperFile = (facts) => fs.writeFileSync(helperFile, JSON.stringify(facts, null, 2) + '\n');

let world, browser;
try {
  fs.rmSync(helperFile, { force: true });
  // Set up already: the provider and indexer of the world's config, a TMDB key and the Biome, so the Install page is open.
  world = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } }, selfAliases: ['http://192.168.1.21:1338'] });
  const user = await world.setupUser();
  const { manifestKey, token } = user;
  await world.setUpBiome(user);
  const port = () => new URL(world.base).port;
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP codename-kaiju.lan 127.0.0.1'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const link = (base = '192.168.1.20:1338') => `http://${base}/stremio/${manifestKey}/manifest.json`;
  const installAtLocalhost = async () => {
    await page.goto(`http://localhost:${port()}/install`);
    await page.locator('main h1').filter({ hasText: 'Install' }).waitFor();
  };
  const showsHelpersLink = async () => {
    await installAtLocalhost();
    const box = page.getByRole('textbox', { name: 'Manifest link' });
    await box.waitFor();
    assert.equal(await box.inputValue(), link());
    await page.getByText("Built from this computer's address on your network, which Codename: Kaiju's helper found, http://192.168.1.20:1338", { exact: false }).waitFor();
    assert.equal(await page.getByLabel("This computer's address", { exact: true }).count(), 0, 'nothing to type');
    await page.getByText("Codename: Kaiju is for use at home. Don't forward its port from your router.", { exact: false }).waitFor({ timeout: 3000 });
  };

  await check('without the helper\'s file the Install page is as today: opened at localhost it asks for the address, opened at a network address it uses that', async () => {
    await installAtLocalhost();
    await page.getByLabel("This computer's address", { exact: true }).waitFor();
    const lan = await getWithHost(world.base, '/api/install/link', `codename-kaiju.lan:${port()}`, token);
    assert.deepEqual(lan.json, { url: link(`codename-kaiju.lan:${port()}`), profiles: [{ key: manifestKey, name: 'King of the Kaiju', default: true, url: link(`codename-kaiju.lan:${port()}`) }], address: `http://codename-kaiju.lan:${port()}`, from: 'browser' });
  });

  await check('a helper\'s file with only the install\'s sleep fact changes nothing', async () => {
    writeHelperFile({ desktopSleepsWhenPluggedIn: false });
    const local = await getWithHost(world.base, '/api/install/link', `localhost:${port()}`, token);
    assert.equal(local.json.url, null, local.body);
    assert.equal(local.json.askAddress, true, local.body);
  });

  await check('with the helper\'s address written while Codename: Kaiju runs, the Install page opened at localhost links to the helper\'s address and port, with nothing typed', async () => {
    writeHelperFile({ desktopSleepsWhenPluggedIn: false, address: '192.168.1.20', port: 1338 });
    await showsHelpersLink();
    // The helper's address comes before the browser's: a viewer at any address gets the same link.
    const lan = await getWithHost(world.base, '/api/install/link', `codename-kaiju.lan:${port()}`, token);
    assert.deepEqual(lan.json, { url: link(), profiles: [{ key: manifestKey, name: 'King of the Kaiju', default: true, url: link() }], address: 'http://192.168.1.20:1338', from: 'helper' });
  });

  await check('Codename: Kaiju restarted with its config folder kept still links to the helper\'s address', async () => {
    await world.restart();
    await showsHelpersLink();
  });

  await check('a helper\'s file naming no private network address and port is not used', async () => {
    for (const facts of [{ address: 'codename-kaiju.example.org', port: 1338 }, { address: '203.0.113.7', port: 1338 },
      { address: '127.0.0.1', port: 1338 }, { address: '192.168.1.20', port: 70000 }, { address: '192.168.1.20', port: '1338' },
      { address: '192.168.1.20/x?', port: 1338 }, ['192.168.1.20', 1338]]) {
      writeHelperFile(facts);
      const local = await getWithHost(world.base, '/api/install/link', `localhost:${port()}`, token);
      assert.equal(local.json.url, null, `${JSON.stringify(facts)}: ${local.body}`);
    }
    fs.writeFileSync(helperFile, '{"address": "192.168.1.20", "po');
    const local = await getWithHost(world.base, '/api/install/link', `localhost:${port()}`, token);
    assert.equal(local.json.askAddress, true, local.body);
  });

  await check('an address saved on the Install page comes before the helper\'s', async () => {
    writeHelperFile({ address: '192.168.1.20', port: 1338 });
    const saved = await fetch(world.base + '/api/install/address', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ address: 'http://192.168.1.21:1338' }) });
    assert.equal(saved.status, 200, await saved.text());
    const r = await getWithHost(world.base, '/api/install/link', `localhost:${port()}`, token);
    assert.deepEqual(r.json, { url: link('192.168.1.21:1338'), profiles: [{ key: manifestKey, name: 'King of the Kaiju', default: true, url: link('192.168.1.21:1338') }], address: 'http://192.168.1.21:1338', from: 'saved' });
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
