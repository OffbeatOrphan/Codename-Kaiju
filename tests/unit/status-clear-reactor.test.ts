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
const { clearCacheWith } = await import('../../src/status/clearCache.ts');
const { remember, recall, clearReadyCache, forgetDeadSources } = await import('../../src/play/sourceMemory.ts');
const { pressOf, recentPlays, todayOf } = await import('../../src/status/plays.ts');
const { verdictOf } = await import('../../src/status/verdict.ts');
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
let searchCount = 0;

before(async () => {
  savedBackendEnv = process.env.BACKEND_ID;
  const app = express();
  app.use('/api/status', createStatusRoutes({
    version: '0.9.0-test',
    clearCache: clearCacheWith(() => { const n = searchCount; searchCount = 0; return n; }),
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
  setKaijuBackendForTests(createKaijuBackend({ socketPath: sock.socketPath }));
  clearReadyCache();
  forgetDeadSources();
  searchCount = 0;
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
async function clear<T>(what: 'cache' | 'history'): Promise<{ status: number; said: T }> {
  let answer!: { status: number; said: T };
  await captureLogs(async () => {
    const resp = await fetch(`${baseUrl}/api/status/clear-${what}`, { method: 'POST' });
    answer = { status: resp.status, said: await resp.json() as T };
  });
  return answer;
}

test('Clear cache empties the Reactor whole (scope "all") and forgets the searches, the ready Sources and the dead marks', async () => {
  await rememberBoth();
  searchCount = 2;
  const { status, said } = await clear<{ searches: number; sources: number; freedBytes: number; message: string }>('cache');
  assert.equal(status, 200);
  assert.deepEqual(sock.clearCalls, [{ scope: 'all' }]);
  assert.deepEqual([said.searches, said.sources, said.freedBytes], [2, 2, 12 * 1024 * 1024]);
  assert.match(said.message, /2 saved searches.*2 Sources.*12(\.0)?\s*MB of cached video\. Settings stay\./i);
  assert.equal(recall(READY).ready, undefined);
  assert.equal(recall(DEAD).dead, undefined);

  sock.setFreed(0, 0);
  const again = await clear<{ freedBytes: number; message: string }>('cache');
  assert.deepEqual([again.status, again.said.freedBytes, again.said.message], [200, 0, 'The cache was already empty. Settings stay.']);
});

test('a Clear cache the Reactor could not do says so, and has forgotten nothing', async () => {
  await rememberBoth();
  sock.setFailClear(true);
  const { status, said } = await clear<{ error: string }>('cache');
  assert.equal(status, 500);
  assert.match(said.error, /^the Yamata Reactor could not clear its cache: /);
  assert.ok(recall(READY).ready);
  assert.ok(recall(DEAD).dead);
});

test('Clear history empties Recent plays and Today, and nothing else', async () => {
  await rememberBoth();
  await captureLogs(async () => {
    pressOf({ key: 'play-1', title: 'Ready Film (2026)', releases: [READY.title], fresh: true }).played(READY.title, 'Mock');
  });
  assert.equal(recentPlays().length, 1);
  searchCount = 2;
  const { status, said } = await clear<{ plays: number; message: string }>('history');
  assert.equal(status, 200);
  assert.deepEqual(said, { plays: 1, message: 'History cleared.' });
  assert.equal(recentPlays().length, 0);
  assert.equal(todayOf().plays, 0);
  assert.deepEqual(sock.clearCalls, [], 'the Reactor is not asked');
  assert.ok(recall(READY).ready);
  assert.ok(recall(DEAD).dead);
  assert.equal(searchCount, 2);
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
  const data = await resp.json() as { cachesVideo: boolean; connections: { reactor: { tone: string; label?: string }; provider: { tone: string } }; verdict: { text: string; reason?: string } };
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

  assert.equal(data.cachesVideo, true, 'the page says cached video goes with Clear cache');

  // The page takes the Backend's name from the server, so it names neither itself, whichever runs.
  const page = (file: string) => fs.readFileSync(path.resolve(`ui/src/app/pages/status/${file}`), 'utf8');
  assert.doesNotMatch(page('StatusPage.tsx'), /\b(AltMount|Yamata Reactor|Distributor|NNTP)\b/);
  assert.match(page('StatusPage.tsx'), /Four short steps: create a login, connect, set up your Biome, then install\./);
  // The search box finds the check by its name.
  assert.match(page('status.search.ts'), /words: '[^']*\byamata reactor\b/);
});
