// A settings file (config.json) that is there but can't be read when Codename: Kaiju starts is never taken for a new copy and
// never written over, as its login file is not (ui-users-unreadable.mjs): a copy of it is kept beside it, the settings and
// the Players' links stay closed and say why, the Yamata Reactor is given no provider, and neither /health nor the start-up check the
// Updater reads says all is well. A config.json emptied under a login fails the start-up check too. Mended, it all works again
// after a restart, and one that only lacks its indexers starts with the rest kept.
// The real server (ui-world/world.mjs) is restarted over the config folder as a check's reset does; plain HTTP requests, and
// headless Chromium for the page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-CONFIG-UNREADABLE-001', boundaries: [...UI_WORLD_BOUNDARIES, 'A browser or Player: plain HTTP requests'], results: [] };
const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const FOLDER = root + '/config', CONFIG = FOLDER + '/config.json', STARTUP_CHECK = FOLDER + '/startup-check.json';
const SAYS = /can't read its settings file, config\/config\.json.*left it as it is/s;
let world;
try {
  world = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  const { backend } = world;
  const { token, manifestKey } = await world.setupUser();
  const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(world.base + path, { method, body: body && JSON.stringify(body), headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, json };
  };
  const signedIn = { Authorization: `Bearer ${token}` };
  const until = async (what, ok) => {
    for (const end = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 100))) {
      const got = await ok();
      if (got) return got;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    }
  };
  /** The start-up check of the start just made: the server removes an earlier one before it listens. */
  const startupCheck = () => until('the start-up check', () => { try { return JSON.parse(fs.readFileSync(STARTUP_CHECK, 'utf8')); } catch { return null; } });
  const copies = () => fs.readdirSync(FOLDER).filter((f) => f.startsWith('config.json.unreadable-'));
  const restartOn = async (text) => {
    await world.kill();
    fs.writeFileSync(CONFIG, text);
    await world.restart();
  };

  await until('the Yamata Reactor to have the provider', () => backend.configs.at(-1)?.providers.length === 1);
  await world.kill();
  const good = fs.readFileSync(CONFIG, 'utf8');
  const cut = good.slice(0, Math.floor(good.length / 2));
  const configsBefore = backend.configs.length, startsBefore = backend.starts().length;
  await restartOn(cut);

  await check('the file is left as it is, with one copy beside it', async () => {
    assert.equal(fs.readFileSync(CONFIG, 'utf8'), cut);
    assert.deepEqual(copies().map((f) => fs.readFileSync(`${FOLDER}/${f}`, 'utf8')), [cut]);
  });

  await check('neither /health nor the start-up check says all is well, and /health still answers with the Version', async () => {
    const health = await call('/health');
    assert.deepEqual([health.status, health.json.status], [200, 'config_unreadable']);
    assert.ok(health.json.version);
    const says = await startupCheck();
    assert.deepEqual([says.config, says.provider], ['lost', 'failed'], JSON.stringify(says));
    assert.match(says.configDetail, SAYS);
  });

  await check('the Yamata Reactor starts and is given no provider: none is read from the damaged file', async () => {
    await until('the Yamata Reactor to get its config', () => backend.configs.length > configsBefore);
    assert.equal(backend.starts().length, startsBefore + 1, 'started once');
    assert.deepEqual(backend.configs.slice(configsBefore).flatMap((c) => c.providers), []);
  });

  await check('the settings and the Players\' links stay closed and say why, with a login too', async () => {
    const status = await call('/api/auth/status');
    assert.deepEqual([status.status, status.json.status], [200, 'config_unreadable']);
    assert.match(status.json.error, SAYS);
    for (const [method, path] of [['GET', '/api/config'], ['PUT', '/api/settings'], ['GET', '/api/indexers'], ['POST', '/api/auth/login'], ['POST', '/api/auth/setup'],
      ['GET', `/${manifestKey}/manifest.json`], ['GET', `/stremio/${manifestKey}/stream/movie/tt6718170.json`]]) {
      const r = await call(path, { method, body: method === 'GET' ? undefined : { username: 'viewer', password: 'synthetic-password' }, headers: signedIn });
      assert.equal(r.status, 503, `${method} ${path}: ${r.status} ${r.text.slice(0, 200)}`);
      assert.match(r.json.error, SAYS, path);
    }
    assert.equal(fs.readFileSync(CONFIG, 'utf8'), cut, 'config.json is as it was');
  });

  await check('the page says it in words at both widths, with nothing to sign in to and no overflow', async () => {
    const browser = await chromium.launch();
    try {
      for (const width of [1440, 390]) {
        const page = await (await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, reducedMotion: 'reduce' })).newPage();
        await page.goto(world.base + '/indexers');
        await page.locator('main h1').filter({ hasText: "Your settings file can't be read" }).waitFor();
        assert.match(await page.locator('main').innerText(), /config\/config\.json.*left it as it is.*config\.json\.unreadable-/s);
        assert.equal(await page.getByRole('button', { name: /sign in|create login/i }).count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`);
        assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), [], `axe at ${width}`);
      }
    } finally {
      await browser.close();
    }
  });

  await check('a config.json emptied under a login fails the start-up check', async () => {
    await restartOn('{"indexers":[]}\n'); // what the image makes when there is none
    const says = await startupCheck();
    assert.deepEqual([says.config, says.provider], ['lost', 'failed'], JSON.stringify(says));
    assert.match(says.configDetail, /holds no settings/);
  });

  await check('emptied settings fail it with a damaged login file too', async () => {
    const users = fs.readFileSync(FOLDER + '/users.json', 'utf8');
    await world.kill();
    fs.writeFileSync(FOLDER + '/users.json', users.slice(0, 40));
    await restartOn('{"indexers":[]}\n');
    assert.equal((await startupCheck()).config, 'lost');
    await world.kill();
    fs.writeFileSync(FOLDER + '/users.json', users);
  });

  await check('one that only lacks its indexers starts, with every other setting kept', async () => {
    const { indexers: _, ...rest } = JSON.parse(good);
    await restartOn(JSON.stringify(rest));
    assert.deepEqual([(await call('/health')).json.status, (await call('/health')).json.indexers], ['ok', 0]);
    assert.equal((await call('/api/indexers', { headers: signedIn })).status, 200);
    const kept = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    for (const k of ['healthChecks', 'searchConfig', 'setupFinished']) assert.deepEqual(kept[k], rest[k], k);
  });

  await check('mended, it all works again after a restart', async () => {
    await restartOn(good);
    assert.equal((await call('/health')).json.status, 'ok');
    assert.equal((await call('/api/auth/status')).json.status, 'login_required');
    assert.equal((await call('/api/config', { headers: signedIn })).status, 200);
    assert.equal((await call(`/${manifestKey}/manifest.json`)).status, 200);
    assert.ok(!('config' in await startupCheck()));
    await until('the Yamata Reactor to have the provider again', () => backend.configs.at(-1).providers.length === 1);
    assert.equal(copies().length, 1, 'the copy stays, for its user to remove');
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop();
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
