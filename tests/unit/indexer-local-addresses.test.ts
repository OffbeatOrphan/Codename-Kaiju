// An indexer the owner added at an internet address is never followed to an address on this computer or the home
// network: not by a redirect, not by an NZB link, whether the host is written as an IP address (IPv6 forms too) or is a
// name that resolves there. One added at a local address goes wherever it says.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-local-addresses.test.ts
import './own-config.ts';
import { test, after, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import axios from 'axios';
import { configData, CONFIG_FILE } from '../../src/config/index.ts';
import type dns from 'node:dns';
import express from 'express';
import { grabNzb, walkGrab } from '../../src/backends/nzbGrab.ts';
import { lineTimes } from '../../src/indexers/lineDown.ts';
import { fetchFromIndexer } from '../../src/indexerFetch.ts';
import { indexerIsLocal } from '../../src/indexers/indexerPlace.ts';
import { indexerDns, isLocalIp, publicLookup } from '../../src/localAddress.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { createIndexerRoutes } from '../../src/routes/indexers.ts';
import { createIndexerTableRoutes } from '../../src/routes/indexerTable.ts';
import { checkIndexer } from '../../src/status/connections.ts';
import type { UsenetIndexer } from '../../src/types.ts';
import { captureLogs } from './capture-logs.ts';

const NZB = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file subject="x"><segments><segment bytes="1" number="1">a@b</segment></segments></file></nzb>';
const RSS = '<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>x</title>'
  + '<item><title>Synthetic.Film.2026.1080p.WEB-DL.H264-GRP</title><link>http://127.0.0.1/1.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>'
  + '<newznab:attr name="size" value="5000000000"/><newznab:attr name="category" value="2040"/></item></channel></rss>';
const CAPS = '<?xml version="1.0"?><caps><searching><search available="yes"/><movie-search available="yes" supportedParams="q,imdbid"/>'
  + '<tv-search available="yes" supportedParams="q,season,ep"/></searching></caps>';

/** A program on this computer that no indexer on the internet may send the app to: it counts what reaches it. */
const reached: string[] = [];
const answer = (req: http.IncomingMessage, res: http.ServerResponse) => {
  const { pathname, searchParams } = new URL(req.url ?? '/', 'http://x');
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  res.end(pathname.endsWith('.nzb') ? NZB : searchParams.get('t') === 'caps' || pathname.endsWith('/caps') ? CAPS : RSS);
};
const local = http.createServer((req, res) => { reached.push(req.url ?? ''); answer(req, res); });
/** The same, listening on IPv6's loopback, when this computer has one. */
const local6 = http.createServer((req, res) => { reached.push(req.url ?? ''); answer(req, res); });
/** An indexer: /to/<address> redirects there, everything else is answered as an indexer does. */
const indexer = http.createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://x');
  if (pathname.startsWith('/to/')) { res.writeHead(302, { Location: decodeURIComponent(pathname.slice(4)) }); res.end(); return; }
  answer(req, res);
});

let localPort = 0, indexerPort = 0, has6 = false;
const servers = [local, local6, indexer];
const saved = configData.indexers;
before(async () => {
  await new Promise<void>(r => local.listen(0, '127.0.0.1', () => r()));
  localPort = (local.address() as { port: number }).port;
  has6 = await new Promise<boolean>(r => { local6.once('error', () => r(false)); local6.listen(localPort, '::1', () => r(true)); });
  await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
  indexerPort = (indexer.address() as { port: number }).port;
  // The indexer on the internet is a made-up name: its requests are sent to the stand-in on loopback, as the browser
  // suites send a preset's address (tests/integration/ui/redirect-lookups.mjs).
  axios.interceptors.request.use((cfg) => {
    if (cfg.url?.startsWith('http://indexer.test/')) cfg.url = `http://127.0.0.1:${indexerPort}/` + cfg.url.slice('http://indexer.test/'.length);
    return cfg;
  });
});
after(() => {
  configData.indexers = saved;
  for (const s of servers) { s.closeAllConnections(); s.close(); }
});
beforeEach(() => {
  reached.length = 0;
  configData.indexers = [
    { name: 'Internet', url: 'http://indexer.test/api', apiKey: 'k', enabled: true, local: false },
    { name: 'Home', url: `http://127.0.0.1:${indexerPort}/api`, apiKey: 'k', enabled: true, local: true },
  ] as UsenetIndexer[];
});

let n = 0;
async function grab(url: string, from: string | undefined): Promise<{ nzb?: string; err?: Error }> {
  let nzb: string | undefined, err: Error | undefined;
  await captureLogs(async () => {
    try { nzb = await grabNzb(`${url}?n=${++n}`, `Local Address Test ${n}`, { indexerName: from }); } catch (e) { err = e as Error; }
  });
  return { nzb, err };
}
async function search(ix: Partial<UsenetIndexer>): Promise<{ found: number; failure?: string }> {
  const searcher = new UsenetSearcher({ apiKey: 'k', enabled: true, ...ix } as UsenetIndexer);
  let found: unknown[] = [];
  await captureLogs(async () => { found = await searcher.search('anything'); });
  return { found: found.length, failure: searcher.failure() };
}
const internet = () => configData.indexers[0];
const home = () => configData.indexers[1];

/** The ways an address on this computer is written: IPv4, its short, hex and whole-number forms, a name, and IPv6. */
const LOCAL_HOSTS = ['127.0.0.1', '127.1', '0x7f.0.0.1', '2130706433', 'localhost', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::127.0.0.1]', '[64:ff9b::7f00:1]'];

for (const host of LOCAL_HOSTS) {
  test(`an NZB link at ${host} from an indexer on the internet is not fetched`, async () => {
    const { nzb, err } = await grab(`http://${host}:${localPort}/1.nzb`, 'Internet');
    assert.deepEqual(reached, [], 'nothing reached the local program');
    assert.equal(nzb, undefined);
    assert.match(err?.message ?? '', /on this computer or the home network/);
  });

  test(`a search an indexer on the internet redirects to ${host} is not followed`, async () => {
    const to = encodeURIComponent(`http://${host}:${localPort}/api`);
    const { found, failure } = await search({ ...internet(), url: `http://indexer.test/to/${to}` });
    assert.deepEqual(reached, [], 'nothing reached the local program');
    assert.equal(found, 0);
    assert.match(failure ?? '', /on this computer or the home network/);
  });
}

test('an NZB link at a local address from an indexer that is not saved is not fetched', async () => {
  for (const from of ['Removed since', undefined]) {
    const { err } = await grab(`http://127.0.0.1:${localPort}/1.nzb`, from);
    assert.match(err?.message ?? '', /on this computer or the home network/, String(from));
  }
  assert.deepEqual(reached, []);
});

test('an indexer added at a local address links to itself, to other local addresses and is redirected there', async () => {
  const own = await grab(`http://127.0.0.1:${indexerPort}/1.nzb`, 'Home');
  assert.equal(own.err, undefined, own.err?.message);
  const other = await grab(`http://localhost:${localPort}/2.nzb`, 'Home');
  assert.equal(other.err, undefined, other.err?.message);
  assert.equal(reached.length, 1);
  const to = encodeURIComponent(`http://127.0.0.1:${localPort}/api`);
  const { found, failure } = await search({ ...home(), url: `http://127.0.0.1:${indexerPort}/to/${to}` });
  assert.equal(found, 1, failure);
  assert.equal(reached.length, 2);
  if (has6) assert.equal((await grab(`http://[::1]:${localPort}/3.nzb`, 'Home')).err, undefined);
});

test('an indexer on the internet is still searched, and its own links are fetched', async () => {
  const { found, failure } = await search(internet());
  assert.equal(found, 1, failure);
});

// --- Names: the addresses a name has are checked as the connection is made ---

const realLookup = indexerDns.lookup;
after(() => { indexerDns.lookup = realLookup; });
/** Runs with these names' addresses made up (a function: asked anew at each lookup), and says how often each was looked up. */
async function withNames(names: Record<string, string[] | (() => string[])>, run: (looked: Record<string, number>) => Promise<void>): Promise<void> {
  const looked: Record<string, number> = {};
  indexerDns.lookup = ((host: string, options: dns.LookupOptions, cb: (...a: unknown[]) => void) => {
    const made = names[host];
    if (!made) return (realLookup as (...a: unknown[]) => void)(host, options, cb);
    looked[host] = (looked[host] ?? 0) + 1;
    const found = (typeof made === 'function' ? made() : made).map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
    if (found.length === 0) cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }));
    else if (options.all) cb(null, found);
    else cb(null, found[0].address, found[0].family);
  }) as typeof dns.lookup;
  try { await run(looked); } finally { indexerDns.lookup = realLookup; }
}
const ON_THE_INTERNET = '203.0.113.7'; // a documentation address: nothing answers there

for (const [what, addresses] of Object.entries({
  'a local address': ['127.0.0.1'],
  'an internet address and a local one': [ON_THE_INTERNET, '127.0.0.1'],
  'a local address wrapped in IPv6': ['::ffff:127.0.0.1'],
  'the cloud metadata address': ['169.254.169.254'],
})) {
  test(`a name that resolves to ${what} is not connected to for an indexer on the internet`, async () => {
    await withNames({ 'elsewhere.test': addresses }, async () => {
      const link = await grab(`http://elsewhere.test:${localPort}/1.nzb`, 'Internet');
      assert.match(link.err?.message ?? '', /elsewhere\.test is on this computer or the home network/);
      const to = encodeURIComponent(`http://elsewhere.test:${localPort}/api`);
      const redirected = await search({ ...internet(), url: `http://indexer.test/to/${to}` });
      assert.match(redirected.failure ?? '', /elsewhere\.test is on this computer or the home network/);
      // The indexer's own name too: saved as on the internet, it must connect to an internet address at every request.
      const own = await search({ name: 'Moved', url: `http://elsewhere.test:${localPort}/api`, local: false });
      assert.match(own.failure ?? '', /elsewhere\.test is on this computer or the home network/);
    });
    assert.deepEqual(reached, [], 'nothing reached the local program');
  });
}

test('a name with an internet address when it is checked and a local one when it is connected to is not connected to', async () => {
  let asked = 0;
  await withNames({ 'changes.test': () => (asked++ === 0 ? [ON_THE_INTERNET] : ['127.0.0.1']) }, async () => {
    const added: unknown[] = [];
    const app = express();
    app.use(express.json());
    app.use('/api/indexers', createIndexerRoutes({
      getIndexers: () => [], addIndexer: (i) => { added.push(i); return { ...i, enabled: true }; },
      fetchIndexerCaps: async () => { throw new Error('not asked'); }, fetchFromIndexer,
    }));
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise<void>(r => server.once('listening', () => r()));
    let res: Response | undefined;
    await captureLogs(async () => {
      res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers/add`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Changes', url: `http://changes.test:${localPort}/api`, apiKey: 'k' }),
      });
    });
    assert.equal(res?.status, 422);
    assert.match(((await res!.json()) as { message: string }).message, /on this computer or the home network/);
    assert.deepEqual(added, [], 'not saved');
    assert.ok(asked >= 2, 'looked up again as the connection was made');
  });
  assert.deepEqual(reached, [], 'nothing reached the local program');
});

test('a name with a local address when checked and only an internet one when the test search connects is refused on add and update', async () => {
  // Rewrite rebind.test only AFTER localOnly lookup would have run (no URL rewrite here: we assert the lookup itself refuses
  // before any socket connects to ON_THE_INTERNET, and the route returns 422 with the internet-address error).
  let addAsked = 0;
  await withNames({ 'rebind-add.test': () => (addAsked++ === 0 ? ['127.0.0.1'] : [ON_THE_INTERNET]) }, async () => {
    const added: unknown[] = [];
    const app = express();
    app.use(express.json());
    app.use('/api/indexers', createIndexerRoutes({
      getIndexers: () => [], addIndexer: (i) => { added.push(i); return { ...i, enabled: true }; },
      fetchIndexerCaps: async () => { throw new Error('not asked'); }, fetchFromIndexer,
    }));
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise<void>(r => server.once('listening', () => r()));
    let res: Response | undefined;
    await captureLogs(async () => {
      res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers/add`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'RebindAdd', url: `http://rebind-add.test:${indexerPort}/api`, apiKey: 'k' }),
      });
    });
    assert.equal(res?.status, 422);
    assert.match(((await res!.json()) as { message: string }).message, /internet address/);
    assert.deepEqual(added, [], 'not saved');
    assert.ok(addAsked >= 2, 'looked up again as the test search connected');
  });

  // Same for POST /api/indexers/:name/update.
  const write = fs.writeFileSync, rename = fs.renameSync;
  const writes = mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
    (String(file).startsWith(CONFIG_FILE) ? undefined : (write as (...a: unknown[]) => void)(file, ...rest)));
  const renames = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => (String(to) === CONFIG_FILE ? undefined : rename(from, to)));
  try {
    let editAsked = 0;
    configData.indexers = [{ name: 'RebindEdit', url: 'http://indexer.test/api', apiKey: 'k', enabled: true, local: false }];
    await withNames({ 'rebind-edit.test': () => (editAsked++ === 0 ? ['127.0.0.1'] : [ON_THE_INTERNET]) }, async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/indexers', createIndexerTableRoutes({ fetchFromIndexer }));
      const server = app.listen(0, '127.0.0.1');
      servers.push(server);
      await new Promise<void>(r => server.once('listening', () => r()));
      let res: Response | undefined;
      await captureLogs(async () => {
        res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers/RebindEdit/update`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: `http://rebind-edit.test:${indexerPort}/api`, apiKey: 'k2' }),
        });
      });
      assert.equal(res?.status, 422);
      assert.match(((await res!.json()) as { message: string }).message, /internet address/);
      assert.equal(configData.indexers[0].local, false);
      assert.equal(configData.indexers[0].url, 'http://indexer.test/api');
      assert.ok(editAsked >= 2);
    });
  } finally {
    writes.mock.restore();
    renames.mock.restore();
  }

  // A dual-stack home indexer with both an internet and a local address still connects on its local address and saves as local.
  await withNames({ 'dual-home.test': [ON_THE_INTERNET, '127.0.0.1'] }, async () => {
    const added: Record<string, unknown>[] = [];
    const app = express();
    app.use(express.json());
    app.use('/api/indexers', createIndexerRoutes({
      getIndexers: () => [], addIndexer: (i) => { added.push(i as Record<string, unknown>); return { ...i, enabled: true }; },
      fetchIndexerCaps: async () => { throw new Error('none'); }, fetchFromIndexer,
    }));
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise<void>(r => server.once('listening', () => r()));
    let res: Response | undefined;
    await captureLogs(async () => {
      res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers/add`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'DualHome', url: `http://dual-home.test:${indexerPort}/api`, apiKey: 'k' }),
      });
    });
    assert.equal(res?.status, 200);
    assert.deepEqual(added.map(i => [i.name, i.local]), [['DualHome', true]]);
  });
});

test('a name whose addresses are all on the internet is connected to', async () => {
  await withNames({ 'far.test': [ON_THE_INTERNET] }, async (looked) => {
    // Nothing answers at a documentation address: the request ends by its own limit or the network's word, never by the check.
    await assert.rejects(
      () => fetchFromIndexer(`http://far.test:${localPort}/1.nzb`, { signal: AbortSignal.timeout(300) }),
      (e: Error) => !/home network/.test(e.message),
    );
    assert.equal(looked['far.test'], 1);
  });
});

// --- Every way the app asks an indexer ---

test('the test search and the capabilities of an indexer on the internet are not followed to a local address either', async () => {
  const to = encodeURIComponent(`http://127.0.0.1:${localPort}/api`);
  const tested = await runTestSearch(fetchFromIndexer, `http://indexer.test/to/${to}`, 'k', 'ua', { local: false });
  assert.equal(tested.ok, false);
  assert.match(tested.message, /on this computer or the home network/);
  await assert.rejects(() => captureLogs(() => fetchIndexerCaps(`http://indexer.test/to/${to}`, 'k', false)), /redirect/i);
  assert.deepEqual(reached, []);
  // And for one added at a local address both are.
  const home = `http://127.0.0.1:${indexerPort}/to/`;
  assert.equal((await runTestSearch(fetchFromIndexer, home + to, 'k', 'ua', { local: true })).ok, true);
  await captureLogs(() => fetchIndexerCaps(home + encodeURIComponent(`http://127.0.0.1:${localPort}/caps`), 'k', true));
  assert.equal(reached.length, 2);
});

test('a request that does not say its indexer is local counts as one on the internet', async () => {
  await assert.rejects(() => fetchFromIndexer(`http://127.0.0.1:${localPort}/1.nzb`), /on this computer or the home network/);
  await assert.rejects(() => captureLogs(() => fetchIndexerCaps(`http://127.0.0.1:${localPort}/api`, 'k')), /on this computer or the home network/);
  assert.deepEqual(reached, []);
});

// --- Which indexers are local ---

test('adding an indexer saves whether its address is a local one', async () => {
  const added: Record<string, unknown>[] = [];
  const app = express();
  app.use(express.json());
  app.use('/api/indexers', createIndexerRoutes({
    getIndexers: () => [], addIndexer: (i) => { added.push(i as Record<string, unknown>); return { ...i, enabled: true }; },
    fetchIndexerCaps: async () => { throw new Error('none'); }, fetchFromIndexer,
  }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(r => server.once('listening', () => r()));
  const add = async (name: string, url: string) => {
    let status = 0;
    await captureLogs(async () => {
      status = (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers/add`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, url, apiKey: 'k' }),
      })).status;
    });
    return status;
  };
  await withNames({ 'indexer.test': [ON_THE_INTERNET], 'beside.test': ['192.168.1.20'], 'gone.test': [] }, async () => {
    assert.equal(await add('By address', `http://127.0.0.1:${indexerPort}/api`), 200);
    assert.equal(await add('By name', `http://localhost:${indexerPort}/api`), 200);
    assert.equal(await add('Far', 'http://indexer.test/api'), 200);
    assert.equal(await add('No address', 'http://gone.test/api'), 422);
  });
  assert.deepEqual(added.map(i => [i.name, i.local]), [['By address', true], ['By name', true], ['Far', false]]);
});

test('an entry that does not say is settled once from its own address, and goes on working when that is local', async () => {
  // As the tests' stand-in indexer is saved: by a name that resolves to a local address, with no word on where it is.
  const to = encodeURIComponent(`http://127.0.0.1:${localPort}/api`);
  const { found, failure } = await search({ name: 'Stand-in', url: `http://localhost:${indexerPort}/to/${to}` });
  assert.equal(found, 1, failure);
  assert.equal(reached.length, 1);

  await withNames({
    'beside.test': ['172.17.0.1'], 'both.test': ['192.168.1.20', '2601:db8::20'], 'far.test': [ON_THE_INTERNET],
  }, async (looked) => {
    assert.equal(await indexerIsLocal({ name: 'A', url: 'http://beside.test:1340/a/api' }), true);
    // A home computer's name with a private IPv4 address and the provider's IPv6 one: local, by any local address.
    assert.equal(await indexerIsLocal({ name: 'B', url: 'http://both.test/api' }), true);
    assert.equal(await indexerIsLocal({ name: 'C', url: 'https://far.test/api' }), false);
    assert.equal(await indexerIsLocal({ name: 'D', url: 'http://10.0.0.5:9696/1/api' }), true);
    assert.equal(await indexerIsLocal({ name: 'E', url: 'http://[fd12:3456::1]/api' }), true);
    // What its entry says wins, and nothing is looked up for it.
    assert.equal(await indexerIsLocal({ name: 'F', url: 'http://far.test/api', local: true }), true);
    for (let i = 0; i < 3; i++) await indexerIsLocal({ name: 'A', url: 'http://beside.test:1340/a/api' });
    assert.deepEqual(looked, { 'beside.test': 1, 'both.test': 1, 'far.test': 1 }, 'each looked up once');
  });

  // A name with no address now is not settled: it is asked again at the next request.
  let has: string[] = [];
  await withNames({ 'later.test': () => has }, async (looked) => {
    assert.equal(await indexerIsLocal({ name: 'G', url: 'http://later.test/api' }), false);
    has = ['192.168.1.20'];
    assert.equal(await indexerIsLocal({ name: 'G', url: 'http://later.test/api' }), true);
    assert.equal(looked['later.test'], 2);
  });
});

test('which addresses are local', () => {
  const LOCAL = ['0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1',
    '172.31.255.255', '192.168.1.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'fc00::1',
    'fd00:ec2::254', 'ff02::1', '::ffff:10.0.0.1', '::ffff:a00:1', '::10.0.0.1', '64:ff9b::a00:1', '64:ff9b::10.0.0.1', '2002:a00:1::1',
    '2002:7f00:1::', '64:ff9b:1::127.0.0.1', '64:ff9b:1::808:808', '64:ff9b:1:ffff::1', 'not an address', ''];
  const INTERNET = ['1.1.1.1', '8.8.8.8', '9.255.255.255', '11.0.0.1', '100.63.255.255', '100.128.0.1', '126.255.255.255', '128.0.0.1',
    '169.253.0.1', '169.255.0.1', '172.15.255.255', '172.32.0.1', '192.167.1.1', '192.169.1.1', '198.18.0.1', '203.0.113.7', '223.255.255.255',
    '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808', '64:ff9b:2::808:808', '2002:808:808::1',
    'fbff::1', 'fe7f::1'];
  assert.deepEqual(LOCAL.filter(ip => !isLocalIp(ip)), [], 'each of these is local');
  assert.deepEqual(INTERNET.filter(ip => isLocalIp(ip)), [], 'each of these is on the internet');
});

test('a name the owner adds with a local address among several is a local indexer, and its test search is asked as one', async () => {
  const added: Record<string, unknown>[] = [];
  const asked: (boolean | undefined)[] = [];
  const app = express();
  app.use(express.json());
  app.use('/api/indexers', createIndexerRoutes({
    getIndexers: () => [], addIndexer: (i) => { added.push(i as Record<string, unknown>); return { ...i, enabled: true }; },
    fetchIndexerCaps: async () => { throw new Error('none'); },
    fetchFromIndexer: async (_url, options) => { asked.push(options?.local); return { ok: true, status: 200, statusText: 'OK', text: async () => RSS }; },
  }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(r => server.once('listening', () => r()));
  await withNames({ 'home.test': ['192.168.1.20', '2601:db8::20'], 'home6.test': ['2601:db8::20', 'fd12:3456::20'] }, async () => {
    for (const [name, url] of [['Both', 'http://home.test:9696/1/api'], ['Both IPv6', 'http://home6.test:9696/1/api']]) {
      let status = 0;
      await captureLogs(async () => {
        status = (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers/add`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, url, apiKey: 'k' }),
        })).status;
      });
      assert.equal(status, 200, name);
    }
  });
  assert.deepEqual(asked, [true, true]);
  assert.deepEqual(added.map(i => [i.name, i.local]), [['Both', true], ['Both IPv6', true]]);
});

// --- The other two callers: an edit on the Indexers page, and the Status page's check ---

test("editing an indexer's address settles again whether it is local, saves that, and holds the test search to it", async () => {
  // The settings are saved in the app's memory only: nothing of this test is written over the settings file.
  const write = fs.writeFileSync, rename = fs.renameSync;
  const writes = mock.method(fs, 'writeFileSync', (file: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
    (String(file).startsWith(CONFIG_FILE) ? undefined : (write as (...a: unknown[]) => void)(file, ...rest)));
  const renames = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => (String(to) === CONFIG_FILE ? undefined : rename(from, to)));
  const app = express();
  app.use(express.json());
  app.use('/api/indexers', createIndexerTableRoutes({ fetchFromIndexer }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(r => server.once('listening', () => r()));
  const update = async (body: unknown) => {
    let status = 0, message = '';
    await captureLogs(async () => {
      const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers/Edited/update`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      status = r.status;
      message = ((await r.json()) as { message: string }).message;
    });
    return { status, message };
  };
  const saved = () => { const i = configData.indexers.find(x => x.name === 'Edited')!; return [i.url, i.apiKey, i.local]; };
  const to = encodeURIComponent(`http://127.0.0.1:${localPort}/api`);
  try {
    configData.indexers = [{ name: 'Edited', url: 'http://indexer.test/api', apiKey: 'k', enabled: true, local: false }];
    await withNames({ 'indexer.test': [ON_THE_INTERNET] }, async () => {
      // An internet address whose test search is sent to a local one: refused, and the indexer stays as it was.
      const sent = await update({ url: `http://indexer.test/to/${to}`, apiKey: 'k1' });
      assert.equal(sent.status, 422, sent.message);
      assert.match(sent.message, /on this computer or the home network/);
      assert.deepEqual([saved(), reached], [['http://indexer.test/api', 'k', false], []]);
      // To a local address: a local indexer from now on, which may be sent to local addresses.
      const home = await update({ url: `http://127.0.0.1:${indexerPort}/to/${to}`, apiKey: 'k2' });
      assert.equal(home.status, 200, home.message);
      assert.deepEqual(saved(), [`http://127.0.0.1:${indexerPort}/to/${to}`, 'k2', true]);
      assert.ok(reached.length >= 1, 'its test search was followed to the local address');
      // Back to its internet address: an indexer on the internet again.
      const far = await update({ url: 'http://indexer.test/api', apiKey: 'k3' });
      assert.equal(far.status, 200, far.message);
      assert.deepEqual(saved(), ['http://indexer.test/api', 'k3', false]);
      // A new key alone settles it again too, from the address it keeps.
      configData.indexers[0].local = true;
      const key = await update({ apiKey: 'k4' });
      assert.equal(key.status, 200, key.message);
      assert.deepEqual(saved(), ['http://indexer.test/api', 'k4', false]);
    });
    assert.ok(writes.mock.callCount() > 0 && renames.mock.callCount() > 0, 'each change was saved');
  } finally {
    writes.mock.restore();
    renames.mock.restore();
  }
});

test("the Status page's check of an indexer holds it to where it was added", async () => {
  const to = encodeURIComponent(`http://127.0.0.1:${localPort}/caps`);
  await withNames({ 'indexer.test': [ON_THE_INTERNET] }, async () => {
    let state: Awaited<ReturnType<typeof checkIndexer>> | undefined;
    // Saved as on the internet, and one that is not saved at all (settled from its address): neither is followed.
    configData.indexers = [{ name: 'Checked far', url: `http://indexer.test/to/${to}`, apiKey: 'k', enabled: true, local: false }];
    for (const name of ['Checked far', 'Checked unsaved']) {
      await captureLogs(async () => { state = await checkIndexer({ name, url: `http://indexer.test/to/${to}`, apiKey: 'k' }); });
      assert.equal(state?.tone, 'danger', name);
      assert.match(state?.message ?? '', /on this computer or the home network/, name);
    }
    assert.deepEqual(reached, []);
    // One on the internet that answers by itself is fine, and a local one is followed.
    await captureLogs(async () => { state = await checkIndexer({ name: 'Checked plain', url: 'http://indexer.test/api', apiKey: 'k' }); });
    assert.deepEqual([state?.tone, state?.message], ['ok', 'Answering']);
    configData.indexers = [{ name: 'Checked home', url: `http://127.0.0.1:${indexerPort}/to/${to}`, apiKey: 'k', enabled: true, local: true }];
    await captureLogs(async () => { state = await checkIndexer({ name: 'Checked home', url: `http://127.0.0.1:${indexerPort}/to/${to}`, apiKey: 'k' }); });
    assert.deepEqual([state?.tone, state?.message, reached.length], ['ok', 'Answering', 1]);
  });
});

// The look at whether the line is down (src/indexers/lineDown.ts), through the Walk's grab. `net.connect` is only the
// look's: a request makes its connections through its own agent.
const usualLine = { ...lineTimes };
/** A Walk's grab of an NZB nobody answers for, with every address the look connects to noted; `there`: the hosts that
 *  take a connection. Resolves with the grab's failure and those addresses. */
async function lookedAt(from: string, there: string[], { stop, connectMs = 20 }: { stop?: AbortController; connectMs?: number } = {}) {
  Object.assign(lineTimes, usualLine, { longestMs: 60, nextLookMs: 20, connectMs });
  const looks: string[] = [];
  const connect = net.connect;
  const names = mock.method(indexerDns, 'lookup', ((_name: string, _options: unknown, done: (e: Error) => void) => done(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }))) as typeof dns.lookup);
  const looking = mock.method(net, 'connect', ((to: { host: string; port: number; lookup?: unknown }) => {
    looks.push(`${to.host}:${to.port}${to.lookup === publicLookup ? ' checked' : ''}`);
    stop?.abort();
    // One that never answers, as on a line that is down: nothing listens in its place.
    return there.includes(to.host) ? connect({ host: '127.0.0.1', port: indexerPort }) : new net.Socket();
  }) as typeof net.connect);
  try {
    let err: Error | undefined;
    await captureLogs(async () => { await walkGrab(`http://nzbs.test/${++n}.nzb`, `Line ${n}`, { indexerName: from, stop: stop?.signal }).catch(e => { err = e; }); });
    return { err, looks };
  } finally {
    names.mock.restore();
    looking.mock.restore();
    Object.assign(lineTimes, usualLine);
  }
}

test('the look for a dropped line: an indexer on the internet is looked at by its own address, its name checked, and one at home that is there says nothing of that line', async () => {
  const { err, looks } = await lookedAt('Internet', ['127.0.0.1']);
  assert.match(String(err?.message), /fetch failed/);
  assert.ok(looks.length >= 2, `the line was waited for: ${looks.join(', ')}`);
  assert.deepEqual([...new Set(looks)], ['indexer.test:80 checked']);
});

test('the look for a dropped line goes to no indexer that is switched off, and none is waited for then', async () => {
  configData.indexers = configData.indexers.map(i => (i.name === 'Internet' ? { ...i, enabled: false } : i));
  const { err, looks } = await lookedAt('Internet', []);
  assert.match(String(err?.message), /fetch failed/);
  assert.deepEqual(looks, []);
});

test('the look for a dropped line never connects to an address on the home network that an internet indexer has now', async () => {
  configData.indexers = [{ name: 'Internet', url: `http://127.0.0.1:${localPort}/api`, apiKey: 'k', enabled: true, local: false },
    { name: 'Odd', url: 'ftp://indexer.test/api', apiKey: 'k', enabled: true, local: false }] as UsenetIndexer[];
  const { looks } = await lookedAt('Internet', []);
  assert.deepEqual(looks, []);
});

test('a stop ends the look for a dropped line at once, a connection still being made too', async () => {
  const { looks } = await lookedAt('Internet', [], { stop: new AbortController(), connectMs: 60_000 });
  assert.deepEqual(looks, ['indexer.test:80 checked'], 'one look, cut off');
});
