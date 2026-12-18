// A save Codename: Kaiju cannot write changes nothing. The real Codename: Kaiju server on the UI world (ui-world/world.mjs) runs with its config folder made
// read-only, as on a wrong volume owner or a full disk: a settings save, an indexer added and a provider changed each
// answer that they failed, and afterwards Codename: Kaiju still holds what it held before, so a "failed" answer never leaves
// the change live until a restart. With the folder writable again, the same save goes through. The login and the install
// links (users.json) the same, on a disk that fills up halfway through the write (ui-world/full-disk.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES, USENET_LOGIN } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-CONFIG-WRITE-FAILS-001', boundaries: UI_WORLD_BOUNDARIES.filter((b) => !/Chromium/.test(b)), results: [] };

const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

let world;
try {
  const FULL = root + '/disk-is-full', USERS = root + '/config/users.json';
  world = await createUiWorld({ root, env: { NODE_OPTIONS: `--import ${root}/ui-world/full-disk.mjs`, KAIJU_TEST_FULL_DISK: FULL } });
  const { base } = world;
  const user = await world.setupUser();
  const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const dir = root + '/config';
  /** Run `fn` with the config folder read-only (Codename: Kaiju writes config.json through a temp file beside it). */
  const readOnly = async (fn) => {
    fs.chmodSync(dir, 0o555);
    try { return await fn(); } finally { fs.chmodSync(dir, 0o755); }
  };

  await check('a settings save that cannot be written says so, and the setting stays as it was', async () => {
    assert.equal((await call('GET', '/api/config')).json.entryStyle, 'detailed');
    const r = await readOnly(() => call('PUT', '/api/settings', { entryStyle: 'compact' }));
    assert.notEqual(r.status, 200, JSON.stringify(r.json));
    assert.equal((await call('GET', '/api/config')).json.entryStyle, 'detailed', 'not live in memory');
    assert.equal((await call('PUT', '/api/settings', { entryStyle: 'compact' })).status, 200, 'writable again, it saves');
    assert.equal((await call('GET', '/api/config')).json.entryStyle, 'compact');
  });

  await check('an indexer that cannot be written is not added', async () => {
    const before = (await call('GET', '/api/indexers')).json.map((i) => i.name);
    const r = await readOnly(() => call('POST', '/api/indexers', { name: 'Unsaved indexer', url: 'http://127.0.0.1:9/api', apiKey: 'synthetic' }));
    assert.notEqual(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual((await call('GET', '/api/indexers')).json.map((i) => i.name), before, 'not live in memory');
  });

  await check('a provider change that cannot be written leaves the provider as it was', async () => {
    const { usenet } = world;
    const save = (connections) => call('POST', '/api/usenet/provider', { host: usenet.host, port: usenet.port, useTLS: false, ...USENET_LOGIN, connections });
    const live = async () => (await call('GET', '/api/usenet/provider')).json.provider;
    assert.equal((await save(20)).status, 200);
    const before = await live(), saved = world.savedProviders();
    assert.deepEqual([before.port, before.connections], [usenet.port, 20]);
    const r = await readOnly(() => save(30));
    assert.notEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(usenet.logins.map((l) => l.ok), [true, true], 'the login passed both times: only the write failed');
    assert.deepEqual(await live(), before, 'not live in memory');
    assert.deepEqual(world.savedProviders(), saved);
    assert.equal((await save(30)).status, 200, 'writable again, it saves');
    assert.equal((await live()).connections, 30);
  });

  await check('a login change on a disk that fills up leaves the saved login and install links whole, and so does a Player\'s visit; Codename: Kaiju goes on', async () => {
    const login = (password) => call('POST', '/api/auth/login', { username: user.username, password });
    fs.chmodSync(USERS, 0o600);
    const before = fs.readFileSync(USERS, 'utf8');
    fs.writeFileSync(FULL, '');
    try {
      const r = await call('POST', '/api/account/login', { username: user.username, currentPassword: user.password, newPassword: 'synthetic-password-unsaved' });
      assert.equal(r.status, 500, JSON.stringify(r.json));
      assert.match(r.json.error, /^Not changed: Codename: Kaiju could not save the login/);
      assert.equal(fs.readFileSync(USERS, 'utf8'), before, 'the saved file is whole');
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('users.json')), ['users.json'], 'no half file stays');
      // A Player's visit is noted a minute later, by itself.
      assert.equal((await fetch(`${base}/stremio/${user.manifestKey}/manifest.json`)).status, 200);
      for (const end = Date.now() + 75_000; !/last use.* not saved/.test(world.log()); await new Promise((r) => setTimeout(r, 250))) {
        assert.ok(Date.now() < end, 'the visit was never noted');
        assert.equal(await fetch(base + '/health').then((r) => r.status, () => 'gone'), 200, 'Codename: Kaiju still answers');
      }
      assert.equal(fs.readFileSync(USERS, 'utf8'), before, 'the saved file is whole');
    } finally { fs.rmSync(FULL); }
    assert.equal((await login(user.password)).status, 200, 'the login is the old one');
    assert.equal((await login('synthetic-password-unsaved')).status, 401);
    assert.equal((await call('POST', '/api/account/login', { username: user.username, currentPassword: user.password, newPassword: 'synthetic-password-2' })).status, 200, 'with room again, it saves');
    assert.notEqual(fs.readFileSync(USERS, 'utf8'), before);
    assert.equal(fs.statSync(USERS).mode & 0o777, 0o600, 'still for its own user alone');
    await world.restart();
    assert.equal((await login('synthetic-password-2')).status, 200);
    assert.equal((await fetch(`${base}/stremio/${user.manifestKey}/manifest.json`)).status, 200, 'the install link is the same');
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
