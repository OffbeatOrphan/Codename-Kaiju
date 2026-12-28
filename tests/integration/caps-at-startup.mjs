// Codename: Kaiju at startup (src/server.ts): each enabled Newznab indexer with no caps saved is asked `t=caps` before
// any search, and its caps are saved in config.json (the caps keeper's default keep), so the first search can ask it by
// every ID they list; an entry that does not say whether it is a local indexer is saved with that too
// (src/indexers/indexerPlace.ts). Then a real start's order: Codename: Kaiju starts while nothing listens on the indexer's address (as when
// the indexer starts later), the indexer comes up, and the first search makes Codename: Kaiju fetch
// and keep the caps: a fetch that got no answer starts no wait. The real server process runs on its own config; the
// indexer is fake.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { freePorts } from './parity/free-ports.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-CAPS-AT-STARTUP-001', boundaries: ['The real server process (dist/server.js) on its own config.json and users.json', 'Fake Newznab indexer answering t=caps and searches with nothing found; one stream list asked through the addon'], results: [] };

const CAPS = `<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>`
  + `<tv-search available="yes" supportedParams="q,tvdbid,imdbid,tmdbid,season,ep"/>`
  + `<movie-search available="yes" supportedParams="q,imdbid,tmdbid"/></searching></caps>`;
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
const saved = () => { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return null; } };

let app;
let out = '';
const startServer = port => {
  out = '';
  app = spawn(process.execPath, [root + '/dist/server.js'], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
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
try {
  const indexerPort = await listen((req, res) => {
    const t = new URL(req.url, 'http://x').searchParams.get('t');
    asked.push(t);
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end(t === 'caps' ? CAPS : '<rss><channel></channel></rss>');
  });
  fs.writeFileSync(configFile, JSON.stringify({ cacheEnabled: true, cacheTTL: 9000, indexers: [
    { name: 'Fake', url: `http://127.0.0.1:${indexerPort}/api`, apiKey: 'synthetic-indexer-key', enabled: true },
    { name: 'Off', url: `http://127.0.0.1:${indexerPort}/off/api`, apiKey: 'synthetic-indexer-key', enabled: false }] }, null, 2));
  const [port] = await freePorts(1); // a free port for the server
  startServer(port);

  await until('the caps saved in config.json', () => saved()?.indexers?.find(i => i.name === 'Fake')?.caps?.movieSearchParams);
  const caps = saved().indexers.find(i => i.name === 'Fake').caps;
  assert.deepEqual([caps.movieSearchParams, caps.tvSearchParams],
    [['q', 'imdbid', 'tmdbid'], ['q', 'tvdbid', 'imdbid', 'tmdbid', 'season', 'ep']]);
  assert.equal(saved().indexers.find(i => i.name === 'Off').caps, undefined, "a switched-off indexer's caps are not fetched");
  assert.deepEqual(asked, ['caps'], 'one caps request at startup, before any search');
  // Each entry said nothing on whether its address is a local one: settled from the address at the start, and saved.
  await until('both indexers saved as local ones', () => saved()?.indexers?.every(i => i.local === true));
  // The line comes through the server's stdout pipe, which can trail the save on disk: wait for it.
  await until('the "Caps of Fake fetched and kept" line', () => /Caps of Fake fetched and kept/.test(out));
  report.results.push({ id: 'caps fetched and saved at startup', status: 'pass' });
  await stopServer();

  // A real start's order: nothing listens on the indexer's address while Codename: Kaiju starts.
  const [laterPort, port2] = await freePorts(2);
  const laterAsked = [];
  fs.writeFileSync(configFile, JSON.stringify({ cacheEnabled: true, cacheTTL: 9000, indexers: [
    { name: 'Later', url: `http://127.0.0.1:${laterPort}/api`, apiKey: 'synthetic-indexer-key', enabled: true }] }, null, 2));
  fs.writeFileSync(root + '/config/users.json', JSON.stringify({ jwtSecret: 'synthetic-secret', users: [{ id: 'u1',
    username: 'synthetic', passwordHash: 'x', manifests: [{ id: 'synthetic-manifest', name: 'Main', createdAt: '2026-11-30T00:00:00Z' }],
    createdAt: '2026-11-30T00:00:00Z' }] }, null, 2));
  startServer(port2);
  await until('the startup caps fetch to fail', () => /Caps of Later could not be fetched/.test(out));
  assert.match(out, /Caps of Later could not be fetched, asked by IMDb for now \(tried again by the next search\)/);
  await until('the server to listen', () => /is running/.test(out));
  // Whether the indexer is a local one is settled from its address alone, so with nothing listening there too.
  await until('the indexer saved as a local one', () => saved()?.indexers?.find(i => i.name === 'Later')?.local === true);

  const indexer = http.createServer((req, res) => {
    const t = new URL(req.url, 'http://x').searchParams.get('t');
    laterAsked.push(t);
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end(t === 'caps' ? CAPS : '<rss><channel></channel></rss>');
  });
  await new Promise(r => indexer.listen(laterPort, '127.0.0.1', r));
  servers.push(indexer);
  const list = fetch(`http://127.0.0.1:${port2}/stremio/synthetic-manifest/stream/movie/tt0133093.json`, { signal: AbortSignal.timeout(60_000) })
    .then(r => r.status, e => String(e));
  await until('the caps saved after the first search', () => saved()?.indexers?.find(i => i.name === 'Later')?.caps?.movieSearchParams);
  assert.deepEqual(saved().indexers.find(i => i.name === 'Later').caps.movieSearchParams, ['q', 'imdbid', 'tmdbid']);
  // The search asks for the title after the caps are kept, and the line comes through the server's stdout pipe, which
  // can trail the save on disk: wait for the list and the line, then look.
  const listed = await list;
  await until('the "Caps of Later fetched and kept" line', () => /Caps of Later fetched and kept/.test(out));
  assert.ok(laterAsked.includes('caps'), 'the search fetched the caps');
  assert.ok(laterAsked.includes('movie'), 'and asked the indexer for the title');
  report.results.push({ id: 'caps fetched and saved by the first search when the indexer came up after Codename: Kaiju', status: 'pass', list: listed });
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: out.slice(-4000) });
} finally {
  app?.kill('SIGKILL');
  servers.forEach(s => s.close());
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
