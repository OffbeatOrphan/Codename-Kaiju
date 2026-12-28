// The indexer proxy was removed. A config.json saved with it loses its settings at startup, the proxy's address and
// login with them, and says so once, in words, without the address; PROXY_MODE and PROXY_URL set on the machine are
// ignored and said so, without their values. A proxy named in HTTP_PROXY / HTTPS_PROXY is never used either: every
// request to an indexer goes straight to it, so a search and the grab that follows it always leave from the same place.
// Each start is a process of its own over a throwaway copy of src/, whose config folder is its own (config.json's place
// is told from where schema.ts lies), so the real startup writes the real file and the repo's config/ is never touched.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-proxy-removed.test.ts
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dropIndexerProxy } from '../../src/config/deletedSettingsMigration.ts';
import { fetchFromIndexer } from '../../src/indexerFetch.ts';
import { grabNzb } from '../../src/backends/nzbGrab.ts';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { captureLogs } from './capture-logs.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('Mine'); // the stand-in indexers here are on loopback: indexers added at a local address

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-proxy-removed-'));
fs.cpSync(path.join(repo, 'src'), path.join(app, 'src'), { recursive: true });
for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(repo, f), path.join(app, f));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
after(() => fs.rmSync(app, { recursive: true, force: true }));

const FOLDER = path.join(app, 'config'), CONFIG = path.join(FOLDER, 'config.json');
beforeEach(() => fs.rmSync(FOLDER, { recursive: true, force: true }));

const PASSWORD = 'synthetic-proxy-password', USER = 'synthetic-proxy-user', PROXY_HOST = '10.11.12.13:8888';
const PROXY_URL = `http://${USER}:${PASSWORD}@${PROXY_HOST}`;
const INDEXER = { name: 'Mine', url: 'http://127.0.0.1:9/api', apiKey: 'synthetic-indexer-key', enabled: true };
const REMOVED = /indexer proxy was removed: searches and NZB downloads now go straight to each indexer/i;
/** Seeded so no later migration saves config.json on this start: the scrub's own save is the one tested. */
const MIGRATED = { headStartMigrated: true };

/** Starts with this config.json, as the server loads its settings; the log, and the file as it is after. */
function start(config: Record<string, unknown> | null, env: Record<string, string> = {}): { log: string; saved: string } {
  if (config) {
    fs.mkdirSync(FOLDER, { recursive: true });
    fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
  }
  const code = `await import('./src/config/index.ts'); console.log('STARTED');`;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(INDEXER_|HEALTH_CHECK_|PROXY_|NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)));
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: app, env: { ...clean, ...env }, encoding: 'utf8' });
  assert.ok(r.status === 0 && r.stdout.includes('STARTED'), `the start crashed (${r.status}):\n${r.stdout}${r.stderr}`);
  return { log: r.stdout + r.stderr, saved: fs.existsSync(CONFIG) ? fs.readFileSync(CONFIG, 'utf8') : '' };
}

/** Nothing of the proxy's address or login is in `text`. */
function noProxyAddress(text: string): void {
  for (const word of [PASSWORD, USER, PROXY_HOST, '10.11.12.13']) assert.ok(!text.includes(word), `"${word}" is in:\n${text}`);
}

// --- The saved settings, scrubbed on load ---

test('a config saved with the proxy on loses every proxy setting, its login with it, and the start says so once', () => {
  const first = start({ ...MIGRATED, indexers: [INDEXER], proxyMode: 'http', proxyUrl: PROXY_URL, proxyIndexers: { Mine: true }, altmountCategory: 'mine' });
  const saved = JSON.parse(first.saved);
  for (const k of ['proxyMode', 'proxyUrl', 'proxyIndexers']) assert.equal(k in saved, false, `${k} is still saved`);
  assert.deepEqual([saved.indexers, saved.altmountCategory], [[INDEXER], 'mine'], 'the other settings are kept');
  noProxyAddress(first.saved);
  assert.match(first.log, REMOVED);
  assert.match(first.log, /straight to (each|the) indexer/i);
  noProxyAddress(first.log);
  assert.equal(fs.readdirSync(FOLDER).filter(f => f.includes('.tmp')).length, 0, 'the save was whole, with no half-written file left');

  const second = start(null);
  assert.doesNotMatch(second.log, REMOVED, 'the notice is said once');
  assert.equal(second.saved, first.saved, 'nothing more changes');
});

for (const [why, proxy] of [
  ['an address saved with the proxy switched off', { proxyMode: 'disabled', proxyUrl: PROXY_URL }],
  ['an address saved with no mode', { proxyUrl: PROXY_URL }],
  ['an old Gluetun address', { gluetunUrl: PROXY_URL, proxyMode: 'gluetun' }],
] as const) {
  test(`${why}: dropped, and the start says the proxy was removed`, () => {
    const { log, saved } = start({ ...MIGRATED, indexers: [INDEXER], ...proxy });
    for (const k of Object.keys(proxy)) assert.equal(k in JSON.parse(saved), false, `${k} is still saved`);
    noProxyAddress(saved);
    assert.match(log, REMOVED);
    noProxyAddress(log);
  });
}

test('a proxy that was off, with no address: its settings go without the notice', () => {
  const { log, saved } = start({ ...MIGRATED, indexers: [INDEXER], proxyMode: 'disabled', proxyUrl: '', proxyIndexers: { Mine: false }, useTor: false });
  for (const k of ['proxyMode', 'proxyUrl', 'proxyIndexers', 'useTor']) assert.equal(k in JSON.parse(saved), false, `${k} is still saved`);
  assert.doesNotMatch(log, REMOVED);
  assert.match(log, /its saved settings \(it was off\) were deleted/);
});

test('a config that never had the proxy is left as it was', () => {
  const config = { ...MIGRATED, indexers: [INDEXER], altmountCategory: 'mine' };
  const before = start(config).saved;
  const { log, saved } = start(null);
  assert.doesNotMatch(log, /proxy/i);
  assert.equal(saved, before);
});

test('PROXY_MODE and PROXY_URL set on the machine are ignored, and the start says so without their values', () => {
  const { log, saved } = start({ ...MIGRATED, indexers: [INDEXER] }, { PROXY_MODE: 'http', PROXY_URL: PROXY_URL });
  assert.match(log, /PROXY_MODE, PROXY_URL/);
  assert.match(log, /ignored/i);
  noProxyAddress(log);
  noProxyAddress(saved);
});

test('dropIndexerProxy: what it drops, and whether the proxy was on', () => {
  const cases: [Record<string, unknown>, { dropped: boolean; wasOn: boolean }][] = [
    [{}, { dropped: false, wasOn: false }],
    [{ proxyMode: 'http', proxyUrl: PROXY_URL }, { dropped: true, wasOn: true }],
    [{ proxyMode: 'http' }, { dropped: true, wasOn: true }],
    [{ proxyMode: 'disabled', proxyUrl: '  ' }, { dropped: true, wasOn: false }],
    [{ proxyIndexers: {} }, { dropped: true, wasOn: false }],
    [{ useTor: true, proxyMode: 'tor' }, { dropped: true, wasOn: false }],
    [{ gluetunUrl: PROXY_URL }, { dropped: true, wasOn: true }],
  ];
  for (const [config, want] of cases) {
    const c = { ...config, kept: 1 };
    assert.deepEqual(dropIndexerProxy(c), want, JSON.stringify(config));
    assert.deepEqual(c, { kept: 1 }, JSON.stringify(config));
  }
});

// --- An ambient proxy (HTTP_PROXY, HTTPS_PROXY) is never used ---

const asked: string[] = [];
const indexer = http.createServer((req, res) => {
  const p = new URL(req.url ?? '/', 'http://x').pathname;
  asked.push(p);
  if (p.startsWith('/nzb')) { res.writeHead(200); res.end('<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>'); return; }
  if (p.startsWith('/caps')) { res.writeHead(200); res.end('<caps><searching><search available="yes"/></searching></caps>'); return; }
  res.writeHead(200);
  res.end('<?xml version="1.0"?><rss version="2.0"><channel><item><title>Synthetic.Film.2026.1080p.WEB-DL-GRP</title><link>http://127.0.0.1/1.nzb</link></item></channel></rss>');
});
const viaProxy: string[] = [];
const proxy = http.createServer((req, res) => { viaProxy.push(req.url ?? ''); res.writeHead(502); res.end(); });
proxy.on('connect', (req, socket: net.Socket) => { viaProxy.push(`CONNECT ${req.url}`); socket.destroy(); });
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy'];
const savedEnv = Object.fromEntries(PROXY_ENV.map(k => [k, process.env[k]]));
let base = '';
before(async () => {
  await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>(r => proxy.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(indexer.address() as net.AddressInfo).port}`;
  const at = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
  for (const k of PROXY_ENV) delete process.env[k];
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) process.env[k] = at;
});
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  indexer.close(); indexer.closeAllConnections?.(); proxy.close(); proxy.closeAllConnections?.();
});

test('with HTTP_PROXY and HTTPS_PROXY set, a search, the capabilities, the test search and a grab all go straight to the indexer', async () => {
  asked.length = 0; viaProxy.length = 0;
  let found: unknown[] = [];
  await captureLogs(async () => {
    found = await new UsenetSearcher({ name: 'Mine', url: `${base}/api`, apiKey: 'k' } as any).search('anything');
    await fetchIndexerCaps(`${base}/caps`, 'k', true);
    assert.equal((await runTestSearch(fetchFromIndexer, `${base}/api`, 'k', 'ua', true)).ok, true);
    await grabNzb(`${base}/nzb/grab`, 'Synthetic', undefined, '', 'Mine');
  });
  assert.equal(found.length, 1);
  assert.deepEqual(viaProxy, [], 'nothing went through the proxy');
  assert.deepEqual(asked, ['/api', '/caps', '/api', '/nzb/grab']);
});

/** The modules server.ts imports, in order. */
const serverImports = (): string[] =>
  [...fs.readFileSync(path.join(repo, 'src', 'server.ts'), 'utf8').matchAll(/^import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"];?$/gm)].map(m => m[1]);

test('the server starts by setting no axios request to read HTTP_PROXY, before any module that asks anything', async () => {
  const imports = serverImports();
  const at = imports.indexOf('./utils/noEnvProxy.js');
  assert.ok(at >= 0, 'server.ts imports src/utils/noEnvProxy.ts');
  assert.deepEqual(imports.slice(0, at), ['./utils/envFile.js', './utils/appLogFirst.js'], 'only the env file and the log come before it');
  // The server's own first imports, in a process of their own with HTTP_PROXY set: a later axios request (a title
  // lookup's, here to a loopback stand-in) goes straight to where it was sent.
  const firsts = imports.slice(0, at + 1).map(m => (m.startsWith('.') ? `./src/${m.slice(2).replace(/\.js$/, '.ts')}` : m));
  const code = `${firsts.map(m => `await import(${JSON.stringify(m)});`).join(' ')}
    const axios = (await import('axios')).default;
    const r = await axios.get(${JSON.stringify(`${base}/lookup`)});
    console.log('RESULT proxy=' + String(axios.defaults.proxy) + ' status=' + r.status);`;
  asked.length = 0; viaProxy.length = 0;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(NODE_TEST_CONTEXT|NODE_OPTIONS)$/.test(k)));
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: app, env: clean });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const status = await new Promise<number | null>((r) => child.on('close', r));
  const line = out.split('\n').find(l => l.startsWith('RESULT '));
  assert.ok(status === 0 && line, `the start crashed (${status}):\n${out}`);
  assert.equal(line.trim(), 'RESULT proxy=false status=200');
  assert.deepEqual(viaProxy, [], 'nothing went through the proxy');
  assert.deepEqual(asked, ['/lookup']);
});
