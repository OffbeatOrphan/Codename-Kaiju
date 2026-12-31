// Status routes (/api/status/clear-cache, /api/status/clear-history, /api/status) wired to the
// Yamata Reactor over a real Unix domain socket stand-in matching distributor/rust/CONTRACT.md.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/status-clear-reactor.test.ts
import { after, afterEach, before, beforeEach, test as nodeTest, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';

const redirected = redirectConfigDir('ck-status-reactor-');

const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { createStatusRoutes } = await import('../../src/routes/status.ts');
const { cachesOf } = await import('../../src/status/caches.ts');
type Caches = import('../../src/status/caches.ts').Caches;
type Held = import('../../src/status/caches.ts').CachesHeld;
const { cacheNzbContent, hasCachedNzb, clearNzbCache } = await import('../../src/health/nzbContentCache.ts');
const { remember, recall, clearReadyCache, forgetDeadSources } = await import('../../src/play/sourceMemory.ts');
const { pressOf, recentPlays, todayOf } = await import('../../src/status/plays.ts');
const { verdictOf } = await import('../../src/status/verdict.ts');
const { cooldown } = await import('../../src/indexers/cooldown.ts');
const { replyOf } = await import('../../src/indexers/reply.ts');
const { forgetIndexerState } = await import('../../src/indexers/state.ts');
const { configData } = await import('../../src/config/index.ts');

const test = (name: string, fn: (t: TestContext) => Promise<void> | void) =>
  nodeTest(name, { timeout: 20_000 }, fn);

interface ClearCall {
  scope: string;
}

async function startClearSocket() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-clear-sock-'));
  const socketPath = path.join(dir, 'control.sock');
  const clearCalls: ClearCall[] = [];
  let nextFreedCache = 4 * 1024 * 1024;
  let nextFreedAll = 12 * 1024 * 1024;
  let failClear = false;
  let healthOk = true;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.url === '/v1/cache/clear') {
        if (failClear) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'disk cache locked', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'internal' }));
          return;
        }
        const parsed = JSON.parse(body) as { scope: 'cache' | 'all' };
        clearCalls.push({ scope: parsed.scope });
        const freedBytes = parsed.scope === 'all' ? nextFreedAll : nextFreedCache;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ scope: parsed.scope, freedBytes }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/health') {
        if (!healthOk) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not ready', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'not_configured' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          configured: true,
          pool: { plan: 20, open: 2, busy: 0 },
          providers: [{ id: 'p1', plan: 20, open: 2, busy: 0, priority: 0, login_error: '' }],
          playing: false,
          copies: 1,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>(r => server.listen(socketPath, r));
  return {
    socketPath,
    clearCalls,
    setFreed(cacheBytes: number, allBytes: number) { nextFreedCache = cacheBytes; nextFreedAll = allBytes; },
    setFailClear(v: boolean) { failClear = v; },
    setHealthOk(v: boolean) { healthOk = v; },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let sock: Awaited<ReturnType<typeof startClearSocket>>;
let appServer: http.Server;
let baseUrl = '';
let savedBackendEnv: string | undefined;
let kept = { titles: 0, searches: 0 };
let reactorCache = '';
const caches: Caches = cachesOf({
  count: () => ({ ...kept }),
  clear: () => { kept = { titles: 0, searches: 0 }; },
});

before(async () => {
  savedBackendEnv = process.env.BACKEND_ID;
  const app = express();
  app.use(express.json());
  app.use('/api/status', createStatusRoutes({
    version: '0.9.0-test',
    caches,
    profileNameOf: () => undefined,
  }));
  appServer = http.createServer(app);
  await new Promise<void>(r => appServer.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

after(async () => {
  appServer.closeAllConnections();
  await new Promise<void>(r => appServer.close(() => r()));
  if (savedBackendEnv === undefined) delete process.env.BACKEND_ID;
  else process.env.BACKEND_ID = savedBackendEnv;
  setKaijuBackendForTests(null);
  redirected.restore();
});

beforeEach(async () => {
  process.env.BACKEND_ID = 'kaiju';
  sock = await startClearSocket();
  reactorCache = fs.mkdtempSync(path.join(redirected.tmpDir, 'reactor-cache-'));
  setKaijuBackendForTests(createKaijuBackend({ socketPath: sock.socketPath, cacheDir: reactorCache }));
  clearReadyCache();
  forgetDeadSources();
  await clearNzbCache();
  kept = { titles: 0, searches: 0 };
});

afterEach(async () => {
  await sock.close();
  setKaijuBackendForTests(null);
  delete process.env.BACKEND_ID;
});

const READY = { nzbUrl: 'http://indexer.example/ready.nzb', title: 'Ready.Film.2026' };
const DEAD = { nzbUrl: 'http://indexer.example/item.nzb', title: 'Cached.Film.2026' };
const rememberBoth = () => captureLogs(async () => {
  remember({ source: READY, ready: { nzoId: 'job-1', videoPath: 'fid-1', videoSize: 1024 } });
  remember({ source: DEAD, dead: new Error('missing articles'), everyEpisode: true });
});
async function clear<T>(what: 'cache' | 'history', body?: unknown): Promise<{ status: number; said: T }> {
  let answer!: { status: number; said: T };
  await captureLogs(async () => {
    const resp = await fetch(`${baseUrl}/api/status/clear-${what}`, {
      method: 'POST', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    answer = { status: resp.status, said: await resp.json() as T };
  });
  return answer;
}

/** All four caches with something in them: 3 MB of video on disk, 1 title and 2 searches, 1 NZB, 1 healthy and 1 dead Source. */
async function fillAll(): Promise<void> {
  fs.mkdirSync(path.join(reactorCache, 'articles-0', 'ab'), { recursive: true });
  fs.writeFileSync(path.join(reactorCache, 'articles-0', 'ab', 'one'), Buffer.alloc(3 * 1024 * 1024));
  fs.writeFileSync(path.join(reactorCache, 'not-the-cache'), 'x'.repeat(5000));
  kept = { titles: 1, searches: 2 };
  cacheNzbContent(READY.nzbUrl, '<nzb></nzb>');
  await rememberBoth();
}
const held = async () => (await (await fetch(`${baseUrl}/api/status/caches`)).json()) as Held;
type Cleared = { cleared: Partial<Held>; caches: Held; message: string; error?: string };

test('the page reads what is in each cache, and the Reactor is not asked for it', async () => {
  await fillAll();
  const all = await held();
  assert.deepEqual([all.search, all.nzb.files, all.sources], [{ titles: 1, searches: 2 }, 1, { healthy: 1, dead: 1 }]);
  assert.equal(all.video?.bytes, 3 * 1024 * 1024, 'the folders of the video cache alone');
  assert.ok(all.nzb.bytes > 0);
  setKaijuBackendForTests(createKaijuBackend({ socketPath: sock.socketPath, cacheDir: path.join(reactorCache, 'none yet') }));
  assert.equal((await held()).video?.bytes, 0);
});

test('the video cache is left out when the Backend keeps none', async () => {
  const backend = createKaijuBackend({ socketPath: sock.socketPath });
  setKaijuBackendForTests({ ...backend, clearCache: undefined, cacheBytes: undefined } as unknown as typeof backend);
  assert.equal('video' in await held(), false);
  const { status, said } = await clear<Cleared>('cache', { cache: 'video' });
  assert.deepEqual([status, said.error], [400, 'there is no such cache']);
  assert.equal((await clear<Cleared>('cache')).status, 200, 'Clear all clears the others');
});

const EMPTY = { search: { titles: 0, searches: 0 }, nzb: { files: 0, bytes: 0 }, sources: { healthy: 0, dead: 0 } };
for (const [cache, message] of [
  ['search', 'Cleared 1 title and 2 searches.'],
  ['nzb', 'Cleared 1 NZB file.'],
  ['sources', 'Cleared 1 healthy and 1 dead Sources.'],
] as const) {
  test(`clearing "${cache}" clears that alone, says so, and answers with the new numbers`, async () => {
    await fillAll();
    const before = await held();
    const { status, said } = await clear<Cleared>('cache', { cache });
    assert.deepEqual([status, said.message], [200, message]);
    assert.deepEqual(said.cleared, { [cache]: before[cache] });
    assert.deepEqual(said.caches, { ...before, [cache]: EMPTY[cache] });
    assert.deepEqual(await held(), said.caches);
    assert.deepEqual(sock.clearCalls, [], 'the Reactor is not asked');
    assert.equal((await clear<Cleared>('cache', { cache })).said.message, 'It was already empty.');
  });
}

test('one Source alone is a Source, and two or more are Sources, however many of them are dead', async () => {
  const more = { ...READY, nzbUrl: 'http://indexer.example/other.nzb', title: 'Other.Film.2026' };
  for (const [healthy, dead, said] of [[[READY, more], [DEAD], '2 healthy and 1 dead Sources'], [[READY], [], '1 healthy Source'], [[], [DEAD], '1 dead Source']] as const) {
    await captureLogs(async () => {
      for (const source of healthy) remember({ source, ready: { nzoId: 'job-1', videoPath: 'fid-1', videoSize: 1024 } });
      for (const source of dead) remember({ source, dead: new Error('missing articles'), everyEpisode: true });
    });
    assert.equal((await clear<Cleared>('cache', { cache: 'sources' })).said.message, `Cleared ${said}.`);
  }
});

test('clearing the video cache leaves the prepared files (scope "cache") and the rest', async () => {
  await fillAll();
  const before = await held();
  const { said } = await clear<Cleared>('cache', { cache: 'video' });
  assert.deepEqual(sock.clearCalls, [{ scope: 'cache' }]);
  assert.equal(said.message, 'Cleared 4 MB of video.');
  assert.deepEqual({ ...said.caches, video: null }, { ...before, video: null });
});

test('Clear all empties the Reactor whole (scope "all") and every other cache, and says what went', async () => {
  await fillAll();
  const { status, said } = await clear<Cleared>('cache');
  assert.equal(status, 200);
  assert.deepEqual(sock.clearCalls, [{ scope: 'all' }]);
  assert.equal(said.message, 'Cleared 12 MB of video, 1 title, 2 searches, 1 NZB file, and 1 healthy and 1 dead Sources. Settings stay.');
  assert.deepEqual({ ...said.caches, video: null }, { ...EMPTY, video: null });
  assert.equal(recall(READY).ready, undefined);
  assert.equal(recall(DEAD).dead, undefined);
  assert.equal(hasCachedNzb(READY.nzbUrl), false);

  sock.setFreed(0, 0);
  assert.equal((await clear<Cleared>('cache')).said.message, 'Everything was already empty. Settings stay.');
});

test('a video cache that could not be cleared says why, and nothing else is cleared', async () => {
  await fillAll();
  const before = await held();
  sock.setFailClear(true);
  for (const body of [undefined, { cache: 'video' }]) {
    const { status, said } = await clear<Cleared>('cache', body);
    assert.equal(status, 500);
    assert.match(said.error!, /^the Yamata Reactor could not clear its cache: /);
  }
  assert.deepEqual(await held(), before);
});

test('a cache nobody knows is refused, and nothing is cleared', async () => {
  await fillAll();
  const before = await held();
  for (const cache of ['everything', '', null, ['nzb'], 'toString']) assert.equal((await clear<Cleared>('cache', { cache })).status, 400, String(cache));
  assert.deepEqual(await held(), before);
});

test('no clearing touches the settings, the Cooldowns or the day counts', async () => {
  const files = ['config.json', 'indexer-state.json', 'stats.json'].map((f) => path.join(redirected.tmpDir, f));
  for (const f of files) fs.writeFileSync(f, `{"kept":"${path.basename(f)}"}`);
  await fillAll();
  for (const body of [{ cache: 'video' }, { cache: 'search' }, { cache: 'nzb' }, { cache: 'sources' }, undefined]) await clear('cache', body);
  for (const f of files) assert.equal(fs.readFileSync(f, 'utf8'), `{"kept":"${path.basename(f)}"}`);
});

test('Clear history empties Recent plays and Today, and nothing else', async () => {
  await rememberBoth();
  await captureLogs(async () => {
    pressOf({ key: 'play-1', title: 'Ready Film (2026)', releases: [READY.title], fresh: true }).played(READY.title, 'Mock');
  });
  assert.equal(recentPlays().length, 1);
  kept = { titles: 1, searches: 1 };
  const { status, said } = await clear<{ plays: number; message: string }>('history');
  assert.equal(status, 200);
  assert.deepEqual(said, { plays: 1, message: 'History cleared.' });
  assert.equal(recentPlays().length, 0);
  assert.equal(todayOf().plays, 0);
  assert.deepEqual(sock.clearCalls, [], 'the Reactor is not asked');
  assert.ok(recall(READY).ready);
  assert.ok(recall(DEAD).dead);
  assert.deepEqual(kept, { titles: 1, searches: 1 });
});

test('GET /api/status and verdict use Yamata Reactor label and StatusPage.tsx exposes no banned words', async () => {
  configData.healthChecks = {
    providers: [{
      id: 'p1', name: 'Usenet', host: 'news.example', port: 563, useTLS: true,
      username: 'u', password: 'p', enabled: true, type: 'pool', connections: 20,
    }],
    verifyTlsCertificates: true,
  };
  const resp = await fetch(`${baseUrl}/api/status?fresh=1`);
  assert.equal(resp.status, 200);
  const data = await resp.json() as { connections: { reactor: { tone: string; label?: string }; provider: { tone: string } }; verdict: { text: string; reason?: string } };
  assert.deepEqual(Object.keys(data.connections), ['checkedAt', 'reactor', 'provider', 'indexers', 'lookups']);
  assert.equal(data.connections.reactor.tone, 'ok');
  assert.equal(data.connections.reactor.label, 'Yamata Reactor');
  assert.equal(data.connections.provider.tone, 'ok');

  const notSetUpVerdict = verdictOf({
    checkedAt: new Date().toISOString(),
    reactor: { tone: 'ok', state: 'Connected', label: 'Yamata Reactor' },
    provider: { tone: 'off', state: 'Not set up' },
    indexers: { tone: 'off', state: 'None on', list: [], off: 0 },
    lookups: { tone: 'off', state: 'Not set up', tmdb: 'off', tvdb: 'off' },
  });
  assert.equal(notSetUpVerdict.text, 'Codename: Kaiju is not set up yet.');
  assert.equal(notSetUpVerdict.reason, 'Four short steps: create a login, connect, set up your Biome, then install.');

  const downVerdict = verdictOf({
    checkedAt: new Date().toISOString(),
    reactor: { tone: 'danger', state: 'Not answering', detail: 'Yamata Reactor is not answering', label: 'Yamata Reactor' },
    provider: { tone: 'ok', state: 'Connected' },
    indexers: { tone: 'ok', state: '1 answering', list: [], off: 0 },
    lookups: { tone: 'ok', state: 'TMDB connected', tmdb: 'ok', tvdb: 'off' },
  });
  assert.equal(downVerdict.text, 'Nothing can play: Yamata Reactor is not answering.');

  // The page takes the Backend's name from the server, so it names neither itself, whichever runs.
  const page = (file: string) => fs.readFileSync(path.resolve(`ui/src/app/pages/status/${file}`), 'utf8');
  assert.doesNotMatch(page('StatusPage.tsx'), /\b(AltMount|Yamata Reactor|Distributor|NNTP)\b/);
  assert.match(page('StatusPage.tsx'), /Four short steps: create a login, connect, set up your Biome, then install\./);
  // The search box finds the check by its name.
  assert.match(page('status.search.ts'), /words: '[^']*\byamata reactor\b/);
});

test('verdict handles resting indexers directly and through GET /api/status', async () => {
  const baseConnections = {
    checkedAt: new Date().toISOString(),
    reactor: { tone: 'ok' as const, state: 'Connected', label: 'Yamata Reactor' },
    provider: { tone: 'ok' as const, state: 'Connected' },
    lookups: { tone: 'ok' as const, state: 'TMDB connected', tmdb: 'ok' as const, tvdb: 'off' as const },
  };
  const ix = (name: string, tone: 'ok' | 'warn' | 'danger', message: string) => ({
    name, tone, message, checkedAt: baseConnections.checkedAt, is: tone === 'warn' ? 'resting' as const : 'open' as const,
  });

  // 1) Single indexer resting.
  const oneResting = verdictOf({
    ...baseConnections,
    indexers: { tone: 'warn', state: '0 answering, 1 resting', detail: 'IxA: Busy', list: [ix('IxA', 'warn', 'Busy')], off: 0 },
  });
  assert.deepEqual([oneResting.level, oneResting.text], ['warn', 'New titles can\'t be searched now: your indexer is resting.']);

  // 2) Multiple indexers, all resting.
  const allResting = verdictOf({
    ...baseConnections,
    indexers: { tone: 'warn', state: '0 answering, 2 resting', detail: 'IxA: Busy; IxB: Busy', list: [ix('IxA', 'warn', 'Busy'), ix('IxB', 'warn', 'Busy')], off: 0 },
  });
  assert.deepEqual([allResting.level, allResting.text], ['warn', 'New titles can\'t be searched now: every indexer is resting.']);

  // 3) Resting + failing with none answering.
  const restAndFail = verdictOf({
    ...baseConnections,
    indexers: { tone: 'warn', state: '0 answering, 1 resting, 1 failing', detail: 'IxB: Key; IxA: Busy', list: [ix('IxA', 'warn', 'Busy'), ix('IxB', 'danger', 'Key')], off: 0 },
  });
  assert.deepEqual([restAndFail.level, restAndFail.text], ['warn', 'New titles can\'t be searched now: no indexer is answering.']);

  // 4) Resting alongside an answering indexer.
  const mixed = verdictOf({
    ...baseConnections,
    indexers: { tone: 'ok', state: '1 answering, 1 resting', detail: 'IxA: Busy', list: [ix('IxA', 'warn', 'Busy'), ix('IxB', 'ok', 'Answering')], off: 0 },
  });
  assert.deepEqual([mixed.level, mixed.text, mixed.reason], ['ok', 'Everything plays.', 'Resting: IxA (Busy).']);

  // Reach GET /api/status?fresh=1 with a real local indexer resting via Cooldown.
  const prevIndexers = configData.indexers;
  const prevSearchConfig = configData.searchConfig;
  const capsServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end('<caps><searching><search available="yes"/></searching></caps>');
  });
  await new Promise<void>(r => capsServer.listen(0, '127.0.0.1', () => r()));
  const capsUrl = `http://127.0.0.1:${(capsServer.address() as AddressInfo).port}/api`;
  const origFetch = globalThis.fetch;
  try {
    configData.searchConfig = { tmdbApiKey: 'test-tmdb-key' };
    configData.healthChecks = {
      providers: [{ id: 'p1', name: 'Usenet', host: 'news.example', port: 563, useTLS: true, username: 'u', password: 'p', enabled: true, type: 'pool', connections: 20 }],
      verifyTlsCertificates: true,
    };
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).startsWith('https://api.themoviedb.org/')) return new Response('{}', { status: 200 });
      return origFetch(input, init);
    }) as typeof fetch;

    configData.indexers = [{ name: 'RestIx', url: capsUrl, apiKey: 'k', enabled: true, local: true }];
    cooldown.answered('RestIx', 'search', replyOf(429, new Map([['retry-after', '120']]), 'Slow down'), Date.now());
    const onlyResting = await (await origFetch(`${baseUrl}/api/status?fresh=1`)).json() as { verdict: { level: string; text: string; reason?: string } };
    assert.deepEqual([onlyResting.verdict.level, onlyResting.verdict.text], ['warn', 'New titles can\'t be searched now: your indexer is resting.']);

    configData.indexers = [
      { name: 'RestIx', url: capsUrl, apiKey: 'k', enabled: true, local: true },
      { name: 'OkIx', url: capsUrl, apiKey: 'k', enabled: true, local: true },
    ];
    const withAnswering = await (await origFetch(`${baseUrl}/api/status?fresh=1`)).json() as { verdict: { level: string; text: string; reason?: string } };
    assert.deepEqual([withAnswering.verdict.level, withAnswering.verdict.text], ['ok', 'Everything plays.']);
    assert.match(withAnswering.verdict.reason ?? '', /^Resting: RestIx \(/);
  } finally {
    globalThis.fetch = origFetch;
    forgetIndexerState('RestIx');
    configData.indexers = prevIndexers;
    configData.searchConfig = prevSearchConfig;
    capsServer.closeAllConnections();
    await new Promise<void>(r => capsServer.close(() => r()));
  }
});
