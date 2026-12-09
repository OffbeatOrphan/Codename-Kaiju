// A route that fails after an `await`, over HTTP. Express 4 doesn't catch
// the promise an async route returns, so such a failure would be an unhandled rejection and Node would end Codename: Kaiju, plays in
// flight and all. Each check starts its own server and makes one route fail after its await, through the settings
// app's own calls: an indexer removed during its Update test search, and a TMDB key or a Usenet provider whose test
// passes while Codename: Kaiju can't write its config. The route must answer in words, and Codename: Kaiju keep running.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY, USENET_LOGIN } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-ROUTE-ERRORS-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A fake Newznab indexer that answers searches after 1.5 s', 'Codename: Kaiju\'s config folder made read-only for one save'],
  results: [],
};

const CAPS = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] };
const servers = [];

/** A Newznab indexer whose searches answer after 1.5 s; `searched` resolves when the first search arrives. */
async function slowIndexer() {
  let arrived;
  const searched = new Promise((r) => { arrived = r; });
  const s = http.createServer((req, res) => {
    const t = new URL(req.url, 'http://x').searchParams.get('t');
    if (t !== 'caps') arrived();
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end('<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="0" offset="0"/></channel></rss>');
    }, t === 'caps' ? 0 : 1500);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return { url: `http://127.0.0.1:${s.address().port}/api`, searched };
}

/** A server of its own for one check, on an empty config folder as the runner gives each suite, signed in; stopped
 *  after the check. */
async function withServer(options, fn) {
  fs.rmSync(root + '/config', { recursive: true, force: true });
  const world = await createUiWorld({ root, ...options });
  try {
    const user = await world.setupUser();
    const api = async (path, init = {}) => {
      const r = await fetch(world.base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
      return { status: r.status, json: await r.json() };
    };
    await fn({ world, api });
    const alive = await fetch(world.base + '/health').then((r) => r.status, (e) => String(e.cause?.code ?? e));
    assert.equal(alive, 200, 'Codename: Kaiju still answers');
  } catch (e) {
    e.message += `\nserver output:\n${world.log().slice(-2500)}`;
    throw e;
  } finally {
    fs.chmodSync(root + '/config', 0o755);
    await world.stop();
  }
}

/** Codename: Kaiju can't write its config folder while `fn` runs (a full disk, a read-only volume, the wrong owner). */
async function configReadOnly(fn) {
  fs.chmodSync(root + '/config', 0o555);
  try { return await fn(); } finally { fs.chmodSync(root + '/config', 0o755); }
}

const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 4000) });
  }
};

try {
  await check('an indexer removed during its Update test search: the update says so in words, and Codename: Kaiju keeps running', async () => {
    const slow = await slowIndexer();
    await withServer({ config: { indexers: [{ name: 'Slow indexer', url: slow.url, apiKey: 'synthetic-slow-key', enabled: true, caps: CAPS }] } }, async ({ api }) => {
      const name = encodeURIComponent('Slow indexer');
      const update = api(`/api/indexers/${name}/update`, { method: 'POST', body: JSON.stringify({ apiKey: 'synthetic-new-key' }) });
      await slow.searched;
      assert.equal((await api(`/api/indexers/${name}/remove`, { method: 'POST' })).status, 200);
      assert.deepEqual(await update, { status: 404, json: { ok: false, message: 'There is no indexer called Slow indexer. Reload the page to see your indexers.' } });
    });
  });

  await check('a TMDB key that passes its test while the config can\'t be written: the save answers in words, and Codename: Kaiju keeps running', async () => {
    await withServer({}, async ({ api }) => {
      const r = await configReadOnly(() => api('/api/lookups/tmdb', { method: 'POST', body: JSON.stringify({ key: TMDB_KEY }) }));
      assert.equal(r.status, 500, JSON.stringify(r.json));
      assert.deepEqual([r.json.ok, typeof r.json.message], [false, 'string']);
      assert.match(r.json.message, /^Codename: Kaiju hit an error: Failed to save configuration\. Try again/);
    });
  });

  await check('a Usenet provider that passes its test while the config can\'t be written: the save answers in words, and Codename: Kaiju keeps running', async () => {
    await withServer({}, async ({ world, api }) => {
      const body = { host: world.usenet.host, port: world.usenet.port, useTLS: false, ...USENET_LOGIN, connections: 20 };
      const r = await configReadOnly(() => api('/api/usenet/provider', { method: 'POST', body: JSON.stringify(body) }));
      assert.deepEqual(world.usenet.logins, [{ username: USENET_LOGIN.username, ok: true }], 'the login test passed first');
      assert.equal(r.status, 500, JSON.stringify(r.json));
      assert.match(r.json.message, /^Codename: Kaiju hit an error: Failed to save configuration\. Try again/);
    });
  });

  await check('a request Codename: Kaiju can\'t read keeps its own answer: a body that isn\'t JSON gets 400, a too-large one 413, both in words', async () => {
    await withServer({}, async ({ api }) => {
      const broken = await api('/api/settings', { method: 'PUT', body: '{broken-json' });
      assert.equal(broken.status, 400, JSON.stringify(broken.json));
      assert.match(broken.json.message, /^Codename: Kaiju couldn't take that request: /);
      const large = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ extra: 'A'.repeat(5 * 1024 * 1024 + 100) }) });
      assert.equal(large.status, 413, JSON.stringify(large.json));
      assert.match(large.json.message, /^Codename: Kaiju couldn't take that request: /);
    });
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
