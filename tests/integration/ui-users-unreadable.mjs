// A login file that is there but can't be read when Codename: Kaiju starts (cut off, damaged, not a login file) is never
// taken for a new copy, and never written over: the settings stay closed and say why in words, the Players get a clear
// answer, and the file is left as it was, byte for byte. Mended, it works again after a restart.
// The real server (ui-world/world.mjs) over a config folder written as the suite wants it; plain HTTP requests, and headless
// Chromium for the page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import bcrypt from 'bcryptjs';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-USERS-UNREADABLE-001', boundaries: [...UI_WORLD_BOUNDARIES.slice(0, 2), 'A browser or Player: plain HTTP requests'], results: [] };
const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const USERS = root + '/config/users.json', ROUTES = root + '/routes.json', LINK = '11111111-1111-4111-8111-111111111111';
const good = { jwtSecret: 'synthetic-jwt-secret', signIn: true, deviceProfiles: true, users: [{ id: 'synthetic-user', username: 'viewer',
  passwordHash: bcrypt.hashSync('synthetic-password', 10), createdAt: '2026-11-01T00:00:00.000Z',
  manifests: [{ id: LINK, name: 'King of the Kaiju', createdAt: '2026-11-01T00:00:00.000Z' }] }] };
// What could be there instead: cut off in the middle, empty, a login file of no known shape.
const BROKEN = [['cut off', JSON.stringify(good).slice(0, 120)], ['empty', ''], ['not a login file', '[]'], ['no users list', '{"jwtSecret":"x","users":"none"}']];

let world;
try {
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(USERS, BROKEN[0][1]);
  world = await createUiWorld({ root, env: { NODE_OPTIONS: `--import ${root}/ui-world/route-list.mjs`, KAIJU_TEST_ROUTE_LIST: ROUTES } });
  const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(world.base + path, { method, body: body && JSON.stringify(body), headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, json };
  };
  const folder = () => fs.readdirSync(root + '/config').sort();
  const SAYS = /can't read its login file, config\/users\.json.*left it as it is/s;
  const untouched = (was) => {
    assert.equal(fs.readFileSync(USERS, 'utf8'), was, 'users.json is as it was');
    assert.ok(!folder().some((f) => f.startsWith('users.json.')), `no half-written copy beside it: ${folder()}`);
  };

  await check('a file that can\'t be read is no new copy: the settings stay closed and say why, and nothing is written', async () => {
    const was = fs.readFileSync(USERS, 'utf8');
    const status = await call('/api/auth/status');
    assert.deepEqual([status.status, status.json.status], [200, 'users_unreadable']);
    assert.match(status.json.error, SAYS);
    const made = await call('/api/auth/setup', { method: 'POST', body: { username: 'someone', password: 'synthetic-login-1' } });
    assert.equal(made.status, 503, made.text);
    assert.match(made.json.error, SAYS);
    for (const [path, body] of [['/api/auth/login', { username: 'viewer', password: 'synthetic-password' }], ['/api/auth/recovery/code', {}],
      ['/api/auth/recovery', { proof: { kind: 'code', value: 'AAAA-AAAA' } }]]) {
      const r = await call(path, { method: 'POST', body });
      assert.equal(r.status, 503, `${path}: ${r.text}`);
    }
    assert.ok(!fs.existsSync(root + '/config/reset-code.txt'), 'no code was written');
    untouched(was);
  });

  await check('neither /health nor the start-up check the Updater reads says all is well', async () => {
    const health = await call('/health');
    assert.deepEqual([health.status, health.json.status], [200, 'users_unreadable']);
    assert.ok(health.json.version);
    let says = null;
    for (const end = Date.now() + 30_000; !says && Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      try { says = JSON.parse(fs.readFileSync(root + '/config/startup-check.json', 'utf8')); } catch { /* not written yet */ }
    }
    assert.deepEqual([says?.config, says?.provider], ['lost', 'failed'], JSON.stringify(says));
    assert.match(says.configDetail, SAYS);
  });

  await check('no route of the settings answers but the status, and each says why', async () => {
    const was = fs.readFileSync(USERS, 'utf8');
    const routes = JSON.parse(fs.readFileSync(ROUTES, 'utf8')).filter((r) => /^\/api(\/|$)/.test(r.path) && `${r.method} ${r.path}` !== 'GET /api/auth/status')
      .map((r) => ({ ...r, path: r.path.replace(':name', 'Release%20indexer').replace(/:\w+\??/g, LINK) }));
    assert.ok(routes.length > 40, `${routes.length} routes`);
    for (const { method, path } of routes) {
      const r = await call(path, { method, body: method === 'GET' ? undefined : { on: true } });
      assert.equal(r.status, 503, `${method} ${path}: ${r.status} ${r.text.slice(0, 200)}`);
      assert.match(r.json?.error ?? '', SAYS, `${method} ${path}`);
    }
    untouched(was);
  });

  await check('a Player is told in words that the links can\'t be told apart now, and is never sent on', async () => {
    for (const path of [`/${LINK}/manifest.json`, `/stremio/${LINK}/manifest.json`, `/${LINK}/stream/movie/tt6718170.json`, `/${LINK}/play/anything`]) {
      const r = await call(path);
      assert.equal(r.status, 503, `${path}: ${r.text}`);
      assert.match(r.json.error, SAYS, path);
    }
  });

  await check('the page says it in words at both widths, with nothing to sign in to and no overflow', async () => {
    const browser = await chromium.launch();
    try {
      for (const width of [1440, 390]) {
        const page = await (await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, reducedMotion: 'reduce' })).newPage();
        await page.goto(world.base + '/indexers');
        await page.locator('main h1').filter({ hasText: "Your login file can't be read" }).waitFor();
        assert.match(await page.locator('main').innerText(), /config\/users\.json.*left it as it is/s);
        assert.equal(await page.getByRole('button', { name: /sign in|create login/i }).count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`);
        assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), [], `axe at ${width}`);
      }
    } finally {
      await browser.close();
    }
  });

  await check('each kind of unreadable file is left alone at start', async () => {
    for (const [what, text] of BROKEN) {
      fs.writeFileSync(USERS, text); // the running server saves nothing until it is asked to change
      await world.restart();
      assert.equal((await call('/api/auth/status')).json.status, 'users_unreadable', what);
      assert.equal((await call('/api/auth/setup', { method: 'POST', body: { username: 'someone', password: 'synthetic-login-1' } })).status, 503, what);
      untouched(text);
    }
  });

  await check('mended, it works again after a restart, with its login and links', async () => {
    fs.writeFileSync(USERS, JSON.stringify(good, null, 2));
    await world.restart();
    assert.equal((await call('/api/auth/status')).json.status, 'login_required');
    assert.equal((await call('/health')).json.status, 'ok');
    const r = await call('/api/auth/login', { method: 'POST', body: { username: 'viewer', password: 'synthetic-password' } });
    assert.equal(r.status, 200, r.text);
    assert.equal((await call(`/${LINK}/manifest.json`)).status, 200);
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
