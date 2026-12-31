// The fixed User-Agent and Clear cache, through the real server process (dist/server.js) on its own config.
// Codename: Kaiju sends one fixed User-Agent to an indexer, its own name, whatever an old config's User-Agent page held; the
// env override CODENAME_KAIJU_USER_AGENT replaces it. The search cache is always on with a fixed time (no setting): a second
// list of a title is served from the cache, and Status's Clear cache (POST /api/status/clear-cache) makes the next list search again.
// The indexer is fake, on loopback, and so is the Yamata Reactor the server starts, whose saved video Clear cache frees.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createFakeReactor } from './parity/fake-reactor.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-USER-AGENT-CLEAR-CACHE-001', boundaries: ['The real server process (dist/server.js) on its own config.json and users.json', 'Fake Newznab indexer answering t=caps and searches with nothing found; stream lists asked through the addon', 'Fake Yamata Reactor, started by the server as its own program'], results: [] };
let reactor;
const jwt = createRequire(root + '/package.json')('jsonwebtoken');

const CAPS = `<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>`
  + `<tv-search available="yes" supportedParams="q,imdbid"/><movie-search available="yes" supportedParams="q,imdbid"/></searching></caps>`;
const asked = [];
const servers = [];
const listen = async handler => {
  const s = http.createServer(handler);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return s.address().port;
};
const until = async (what, ok, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) if (ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const configFile = root + '/config/config.json';
const freePort = () => listen(() => {}).then(p => { servers.pop().close(); return p; });
let app;
let out = '';
const startServer = (port, env = {}) => {
  out = '';
  app = spawn(process.execPath, [root + '/dist/server.js'], { cwd: root, env: { ...process.env, PORT: String(port), ...reactor.env(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', d => { out += d; });
  app.stderr.on('data', d => { out += d; });
};
const stopServer = async () => {
  if (!app) return;
  const gone = new Promise(r => app.once('exit', r));
  app.kill('SIGKILL');
  await gone;
  app = undefined;
};
const SECRET = 'synthetic-secret';
const user = { id: 'u1', username: 'synthetic', passwordHash: 'x', manifests: [{ id: 'synthetic-manifest', name: 'Main', createdAt: '2026-11-30T00:00:00Z' }], createdAt: '2026-11-30T00:00:00Z' };
// Another user: shares no saved list with the first, only the indexers' kept answers.
const other = { ...user, id: 'u2', username: 'synthetic-two', manifests: [{ ...user.manifests[0], id: 'synthetic-manifest-two' }] };
// An old config: the User-Agent page's four values, and the search cache switched off.
const OLD_USER_AGENTS = { indexerSearch: 'Custom-Search/1.0', nzbDownload: 'Custom-Nzb/1.0', webdavOperations: 'Custom-Dav/1.0', general: 'Custom/1.0' };
const writeConfig = indexerPort => fs.writeFileSync(configFile, JSON.stringify({ cacheEnabled: false, cacheTTL: 0,
  userAgents: OLD_USER_AGENTS, indexers: [{ name: 'Fake', url: `http://127.0.0.1:${indexerPort}/api`, apiKey: 'synthetic-indexer-key', enabled: true }] }, null, 2));
try {
  reactor = await createFakeReactor(async handler => `http://127.0.0.1:${await listen(handler)}`);
  const indexerPort = await listen((req, res) => {
    asked.push({ t: new URL(req.url, 'http://x').searchParams.get('t'), ua: req.headers['user-agent'] });
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end(new URL(req.url, 'http://x').searchParams.get('t') === 'caps' ? CAPS : '<rss><channel></channel></rss>');
  });
  fs.writeFileSync(root + '/config/users.json', JSON.stringify({ jwtSecret: SECRET, users: [user, other] }, null, 2));
  const searches = () => asked.filter(a => a.t === 'movie');

  // An old config's pre-0.2.0 User-Agents and cache settings are ignored; the indexer gets Codename: Kaiju's own.
  writeConfig(indexerPort);
  let port = await freePort();
  startServer(port);
  await until('the server to listen', () => /is running/.test(out));
  const list = (id, manifest = 'synthetic-manifest') => fetch(`http://127.0.0.1:${port}/stremio/${manifest}/stream/movie/${id}.json`, { signal: AbortSignal.timeout(60_000) })
    .then(async r => { await r.arrayBuffer(); return r.status; });
  assert.equal(await list('tt0133093'), 200);
  assert.ok(searches().length > 0, 'the list asked the indexer');
  for (const a of asked) assert.match(a.ua, /^Codename-Kaiju\/\d+\.\d+\.\d+$/, `${a.t} request: Codename: Kaiju's own User-Agent`);
  report.results.push({ id: 'an old config\'s User-Agents are ignored and the indexer gets Codename: Kaiju\'s own', status: 'pass' });

  // The search cache is on whatever the old config said, and Clear cache empties it.
  const before = searches().length;
  assert.equal(await list('tt0133093'), 200);
  assert.equal(searches().length, before, 'the second list of the title is served from the cache');
  assert.equal(await list('tt0133093', 'synthetic-manifest-two'), 200);
  assert.equal(searches().length, before, 'another user\'s list of the title is made from the indexer\'s kept answers');
  report.results.push({ id: 'the same search is sent once, for another user too', status: 'pass' });
  const token = jwt.sign({ userId: user.id, username: user.username }, SECRET, { expiresIn: '1h' });
  const authorized = { Authorization: `Bearer ${token}` };
  const alone = await (await fetch(`http://127.0.0.1:${port}/api/status/clear-cache`, { method: 'POST', headers: { ...authorized, 'Content-Type': 'application/json' }, body: '{"cache":"search"}' })).json();
  assert.ok(alone.cleared.search.titles >= 1 && alone.cleared.search.searches >= 1, `the saved titles and the kept searches are counted: ${JSON.stringify(alone)}`);
  assert.deepEqual([Object.keys(alone.cleared), alone.caches.search], [['search'], { titles: 0, searches: 0 }]);
  assert.equal(reactor.calls.filter(c => c.path === '/v1/cache/clear').length, 0, 'the video is not touched');
  assert.equal(await list('tt0133093'), 200);
  const again = searches().length;
  assert.ok(again > before, 'after clearing the Search cache alone the list searches the indexer again');
  const clear = await fetch(`http://127.0.0.1:${port}/api/status/clear-cache`, { method: 'POST', headers: authorized });
  const cleared = await clear.json();
  assert.equal(clear.status, 200, JSON.stringify(cleared));
  assert.ok(cleared.cleared.search.titles >= 1, 'Clear all forgot the saved title');
  assert.equal(reactor.calls.filter(c => c.path === '/v1/cache/clear').length, 1, 'and had the Reactor free its saved video');
  assert.equal(await list('tt0133093'), 200);
  assert.ok(searches().length > again, 'after Clear all the list searches the indexer again');
  report.results.push({ id: 'the search cache is on, and clearing it, alone or with all, makes the next list search again', status: 'pass' });
  await stopServer();

  // The env override replaces Codename: Kaiju's User-Agent on every indexer request.
  asked.length = 0;
  writeConfig(indexerPort);
  port = await freePort();
  startServer(port, { CODENAME_KAIJU_USER_AGENT: 'Synthetic-Agent/9.9' });
  await until('the server to listen', () => /is running/.test(out));
  assert.equal(await list('tt0111161'), 200);
  assert.ok(searches().length > 0, 'the list asked the indexer');
  for (const a of asked) assert.equal(a.ua, 'Synthetic-Agent/9.9', `${a.t} request: the env's User-Agent`);
  report.results.push({ id: 'CODENAME_KAIJU_USER_AGENT sets the User-Agent sent to an indexer', status: 'pass' });
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), asked, server_output: out.slice(-4000) });
} finally {
  app?.kill('SIGKILL');
  reactor?.close();
  servers.forEach(s => s.close());
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
