// A save Codename: Kaiju cannot write changes nothing. The real Codename: Kaiju server on the UI world (ui-world/world.mjs) runs with its config folder made
// read-only, as on a wrong volume owner or a full disk: a settings save, an indexer added and a provider changed each
// answer that they failed, and afterwards Codename: Kaiju still holds what it held before, so a "failed" answer never leaves
// the change live until a restart. With the folder writable again, the same save goes through.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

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
  world = await createUiWorld({ root });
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
    const [p] = (await call('GET', '/api/health-check/providers')).json;
    const r = await readOnly(() => call('PUT', `/api/health-check/providers/${p.id}`, { port: 9999 }));
    assert.notEqual(r.status, 200, JSON.stringify(r.json));
    assert.equal((await call('GET', '/api/health-check/providers')).json[0].port, p.port, 'not live in memory');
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
