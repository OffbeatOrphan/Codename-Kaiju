// Yamata Reactor Backend (src/backends/kaiju.ts) against a real Unix domain socket HTTP stand-in
// matching distributor/rust/CONTRACT.md. Tests child launch (-socket/-data/-cache), plural providers
// on POST /v1/config, prepare/prepared/jobs/health/live/notices/login-test/cache-clear, probe/stillPrepared,
// refusal semantics (sourceOnly, episodeOnly, hole, 503 busy, 409 cancelled), and backend selection.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/kaiju-backend.test.ts
import { after, afterEach, before, beforeEach, test as nodeTest, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { captureLogs } from './capture-logs.ts';
import { redirectConfigDir } from './redirect-config.ts';

const redirected = redirectConfigDir('ck-kaiju-backend-');
const {
  activeBackendId,
  BACKEND_ID,
  createBackend,
  createKaijuBackend,
  getActiveBackend,
  isSourceFailure,
  isSourceOnlyFailure,
  PrepareCancelledError,
  preparedKey,
  ReactorBusyError,
  resolveReactorBin,
  setKaijuBackendForTests,
} = await import('../../src/backends/index.ts');
type KaijuBackend = import('../../src/backends/index.ts').KaijuBackend;
const { GoesLastError } = await import('../../src/backends/types.ts');
const { backendCapabilities } = await import('../../src/backends/capabilities.ts');

import type { DistributorNotice } from '../../src/distributor/types.ts';
import type { UsenetProvider } from '../../src/types.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('MockIndexer'); // the stand-in indexers here are on loopback: indexers added at a local address

const test = (name: string, fn: (t: TestContext) => Promise<void> | void) =>
  nodeTest(name, { timeout: 20_000 }, fn);

interface RecordedCall {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

type RouteHandler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

/** Real Unix-socket HTTP stand-in implementing distributor/rust/CONTRACT.md. */
async function startReactorStandIn() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reactor-sock-'));
  const socketPath = path.join(dir, 'control.sock');
  const calls: RecordedCall[] = [];
  const overrides = new Map<string, RouteHandler>();
  const noticeStreams = new Set<http.ServerResponse>();
  let noticeOpenWaiters: (() => void)[] = [];

  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    const urlPath = url.split('?')[0];

    if (method === 'GET' && urlPath === '/v1/notices') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.flushHeaders();
      noticeStreams.add(res);
      res.on('close', () => noticeStreams.delete(res));
      const waiters = noticeOpenWaiters;
      noticeOpenWaiters = [];
      waiters.forEach(w => w());
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json: any;
      try { json = body ? JSON.parse(body) : undefined; } catch { json = undefined; }
      calls.push({ method, url, headers: req.headers, body, json });

      const exact = overrides.get(`${method} ${urlPath}`) ?? overrides.get(`${method} ${url}`);
      if (exact) {
        exact(req, res, body);
        return;
      }

      if (method === 'POST' && urlPath === '/v1/config') {
        const providers = Array.isArray(json?.providers) ? json.providers : [];
        const connections = providers.reduce((s: number, p: any) => s + (Number(p.connections) || 0), 0);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ providers: providers.length, connections }));
        return;
      }
      if (method === 'GET' && urlPath === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          configured: true,
          pool: { plan: 30, playback: 15, open: 4, busy: 1 },
          providers: [{ id: 'p1', plan: 30, open: 4, busy: 1, priority: 0, login_error: '' }],
          playing: true,
          copies: 2,
        }));
        return;
      }
      if (method === 'GET' && urlPath === '/v1/live') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          plan: 30,
          open: 4,
          busy: 1,
          by_copy: {},
          other: 1,
          copies: [{
            id: 'file-1', backend: 'kaiju', playing: true,
            total: 100, checked: 50, ahead: 20, read: 10, missing: 0,
            play_bucket: 1, ahead_bucket: 3, buckets: '3210',
          }],
        }));
        return;
      }
      if (method === 'POST' && urlPath === '/v1/login-test') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (method === 'POST' && urlPath === '/v1/cache/clear') {
        const scope = json?.scope === 'all' ? 'all' : 'cache';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ scope, freedBytes: scope === 'all' ? 9_437_184 : 2_097_152 }));
        return;
      }
      if (method === 'DELETE' && urlPath.startsWith('/v1/jobs/')) {
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'not_found' }));
    });
  });

  await new Promise<void>(r => server.listen(socketPath, r));

  return {
    socketPath,
    calls,
    setHandler(key: string, fn: RouteHandler) { overrides.set(key, fn); },
    clearHandlers() { overrides.clear(); },
    waitForNotices(): Promise<void> {
      if (noticeStreams.size > 0) return Promise.resolve();
      return new Promise(resolve => noticeOpenWaiters.push(resolve));
    },
    emitNotice(notice: DistributorNotice) {
      const line = JSON.stringify(notice) + '\n';
      for (const s of noticeStreams) s.write(line);
    },
    async close() {
      for (const s of noticeStreams) s.destroy();
      noticeStreams.clear();
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Tiny local NZB HTTP server so grabSourceNzb fetches real NZB bytes cleanly. */
async function startNzbServer() {
  const sampleNzb = `<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <file poster="p@example" date="1700000000" subject="Movie.2026.1080p.mkv (1/1)">
    <groups><group>alt.binaries.test</group></groups>
    <segments><segment bytes="1024" number="1">seg1@example</segment></segments>
  </file>
</nzb>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-nzb' });
    res.end(sampleNzb);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (tag: string) => `http://127.0.0.1:${port}/${tag}.nzb?apikey=secret-indexer-key`,
    sampleNzb,
    close: () => { server.closeAllConnections(); return new Promise<void>(r => server.close(() => r())); },
  };
}

let standIn: Awaited<ReturnType<typeof startReactorStandIn>>;
let nzbServer: Awaited<ReturnType<typeof startNzbServer>>;
let savedBackendEnv: string | undefined;

before(async () => {
  savedBackendEnv = process.env.BACKEND_ID;
  nzbServer = await startNzbServer();
});

after(async () => {
  await nzbServer.close();
  if (savedBackendEnv === undefined) delete process.env.BACKEND_ID;
  else process.env.BACKEND_ID = savedBackendEnv;
  setKaijuBackendForTests(null);
  redirected.restore();
});

beforeEach(async () => {
  delete process.env.BACKEND_ID;
  setKaijuBackendForTests(null);
  standIn = await startReactorStandIn();
});

afterEach(async () => {
  await standIn.close();
  setKaijuBackendForTests(null);
});

const sampleProviders = (): UsenetProvider[] => [
  {
    id: 'primary-1',
    name: 'Primary',
    host: 'news.primary-secret.example',
    port: 563,
    useTLS: true,
    username: 'secret-user-one',
    password: 'secret-pass-one',
    enabled: true,
    type: 'pool',
    connections: 20,
  },
  {
    id: 'block-2',
    name: 'Backup Block',
    host: 'news.block-secret.example',
    port: 119,
    useTLS: false,
    username: 'secret-user-two',
    password: 'secret-pass-two',
    enabled: true,
    type: 'backup',
    connections: 10,
  },
  {
    id: 'disabled-3',
    name: 'Disabled',
    host: 'news.off.example',
    port: 563,
    useTLS: true,
    username: 'u',
    password: 'p',
    enabled: false,
    type: 'pool',
    connections: 5,
  },
];

function makeBackend(overrides: Partial<Parameters<typeof createKaijuBackend>[0]> = {}): KaijuBackend {
  return createKaijuBackend({
    socketPath: standIn.socketPath,
    getProviders: sampleProviders,
    getVerifyTls: () => false,
    getSettings: () => ({ gate_threshold: 800, check_ahead: true }),
    cache: { memoryBytes: 128 * 1024 * 1024, diskBytes: 3 * 1024 * 1024 * 1024 },
    limits: { maxPrepares: 4, maxStreams: 8, maxStreamsPerBiome: 2 },
    ...overrides,
  });
}

test('the Yamata Reactor is the Backend, whatever an old BACKEND_ID says', () => {
  assert.equal(BACKEND_ID, 'kaiju');
  for (const unknown of [undefined, '', 'nzbdav', 'altmount']) {
    if (unknown === undefined) delete process.env.BACKEND_ID; else process.env.BACKEND_ID = unknown;
    assert.equal(activeBackendId(), 'kaiju', `BACKEND_ID=${unknown}`);
    assert.equal(getActiveBackend().id, 'kaiju');
    assert.equal(backendCapabilities().socketStream, true);
  }
  delete process.env.BACKEND_ID;

  const direct = createBackend('kaiju');
  assert.equal(direct.id, 'kaiju');
  assert.equal(direct.label, 'Yamata Reactor');
  assert.equal(direct.capabilities.socketStream, true);

});

test('POST /v1/config sends the one provider as a list, settings, cache, limits, and accepts empty providers', async () => {
  const b = makeBackend();
  assert.equal(await b.configure(), '');

  const call = standIn.calls.find(c => c.method === 'POST' && c.url === '/v1/config');
  assert.ok(call, 'POST /v1/config was sent');
  // The one provider the Usenet page shows, still as a list: never a saved backup it can't show or switch off.
  assert.deepEqual(call.json.providers, [{
    id: 'primary-1',
    host: 'news.primary-secret.example',
    port: 563,
    tls: true,
    verifyTls: false,
    username: 'secret-user-one',
    password: 'secret-pass-one',
    connections: 20,
    accountType: 'unlimited',
  }]);
  assert.deepEqual(call.json.settings, { gate_threshold: 800, check_ahead: true });
  assert.deepEqual(call.json.cache, { memoryBytes: 128 * 1024 * 1024, diskBytes: 3 * 1024 * 1024 * 1024 });
  assert.deepEqual(call.json.limits, { maxPrepares: 4, maxStreams: 8, maxStreamsPerBiome: 2 });

  // Empty providers array is valid per CONTRACT.md
  const empty = makeBackend({ getProviders: () => [] });
  assert.equal(await empty.configure(), '');
  const emptyCall = standIn.calls.filter(c => c.url === '/v1/config').at(-1);
  assert.deepEqual(emptyCall?.json.providers, []);
});

test('POST /v1/prepare sends full contract payload (episodes, nzbHoles, episode, lane, biome) and never leaks API key in key', async () => {
  standIn.setHandler('POST /v1/prepare', (_req, res, raw) => {
    const body = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      fileId: 'file-abc',
      key: body.key,
      name: 'Show.S02E05.mkv',
      size: 1_500_000_000,
      mime: 'video/x-matroska',
      durationSec: 2700,
      archiveKind: 'rar5',
      libraryHit: false,
      timings: { parseMs: 4, gateMs: 120, archiveMs: 30, durationMs: 10, totalMs: 164 },
    }));
  });

  const b = makeBackend();
  const seenJobs: string[] = [];
  const source = {
    nzbUrl: nzbServer.url('season-pack'),
    title: 'Show.S02.1080p.WEB-DL-GRP',
    indexerName: 'MockIndexer',
    episodePattern: 'S02[. _-]?E05',
    isSeasonPack: true,
    episodesInSeason: 10,
    nzbHoles: [{ file: 'part02.rar', article: 7 }],
    password: 'archive-pass',
  };

  let prepared!: Awaited<ReturnType<KaijuBackend['prepare']>>;
  await captureLogs(async () => {
    prepared = await b.prepare(source, {
      onJob: id => seenJobs.push(id),
      lane: 'readAhead',
      biome: 'biome-living-room',
    });
  });

  assert.equal(seenJobs.length, 1);
  assert.equal(prepared.nzoId, seenJobs[0]);
  assert.equal(prepared.videoPath, 'file-abc');
  assert.equal(prepared.videoSize, 1_500_000_000);
  assert.deepEqual(prepared.offered, ['Show.S02E05.mkv']);
  assert.equal(b.lengthOf('file-abc'), 2700);

  const req = standIn.calls.find(c => c.method === 'POST' && c.url === '/v1/prepare');
  assert.ok(req);
  assert.equal(req.json.jobId, seenJobs[0]);
  assert.equal(req.json.key, preparedKey(source));
  assert.ok(!req.json.key.includes('secret-indexer-key'), 'catalog key never leaks indexer API key');
  assert.equal(Buffer.from(req.json.nzb, 'base64').toString('utf8'), nzbServer.sampleNzb);
  assert.deepEqual(req.json.release, { title: source.title, indexer: 'MockIndexer' });
  assert.deepEqual(req.json.episode, { season: 2, episode: 5, pattern: 'S02[. _-]?E05' });
  assert.equal(req.json.episodes, 10);
  assert.deepEqual(req.json.nzbHoles, [{ file: 'part02.rar', article: 7 }]);
  assert.equal(req.json.password, 'archive-pass');
  assert.equal(req.json.lane, 'readAhead');
  assert.equal(req.json.biome, 'biome-living-room');

  // goesLast hook triggers GoesLastError when durationSec is rejected
  await assert.rejects(
    () => captureLogs(() => b.prepare(source, { lane: 'blocking', goesLast: len => len === 2700 })),
    (err: unknown) => err instanceof GoesLastError && err.length === 2700 && !isSourceFailure(err),
  );
});

test('POST /v1/prepare maps refusals accurately: nzb_hole (sourceOnly/episodeOnly/hole), missing_articles, 503 busy, 409 cancelled, AbortSignal', async () => {
  const b = makeBackend();
  const baseSource = { nzbUrl: nzbServer.url('refusals'), title: 'Test.Release.2026', indexerName: 'MockIndexer' };

  // 1. 422 nzb_hole with sourceOnly + episodeOnly + hole
  standIn.setHandler('POST /v1/prepare', (_req, res) => {
    res.writeHead(422, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: 'the NZB leaves out a piece the video needs',
      isBadSource: true,
      sourceOnly: true,
      episodeOnly: true,
      reason: 'nzb_hole',
      hole: { file: 'ep05.r03', article: 19 },
    }));
  });
  await assert.rejects(
    () => captureLogs(() => b.prepare(baseSource, { lane: 'blocking' })),
    (err: any) => {
      assert.equal(isSourceFailure(err), true);
      assert.equal(isSourceOnlyFailure(err), true);
      assert.equal(err.isEpisodeSpecific, true);
      assert.equal(err.reason, 'nzb_hole');
      assert.deepEqual(err.hole, { file: 'ep05.r03', article: 19 });
      assert.match(err.message, /article 19 of ep05\.r03/);
      return true;
    },
  );

  // 2. 422 missing_articles (whole Release dead)
  standIn.setHandler('POST /v1/prepare', (_req, res) => {
    res.writeHead(422, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: 'missing articles on provider',
      isBadSource: true,
      sourceOnly: false,
      episodeOnly: false,
      reason: 'missing_articles',
    }));
  });
  await assert.rejects(
    () => captureLogs(() => b.prepare(baseSource, { lane: 'blocking' })),
    (err: any) => isSourceFailure(err) && !isSourceOnlyFailure(err) && !err.isEpisodeSpecific && err.reason === 'missing_articles',
  );

  // 3. 503 busy (never a bad Source)
  standIn.setHandler('POST /v1/prepare', (_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: 'as many are under way as the limit allows',
      isBadSource: false,
      sourceOnly: false,
      episodeOnly: false,
      reason: 'busy',
    }));
  });
  await assert.rejects(
    () => captureLogs(() => b.prepare(baseSource, { lane: 'blocking' })),
    (err: unknown) => err instanceof ReactorBusyError && !isSourceFailure(err),
  );

  // 4. 409 cancelled -> PrepareCancelledError
  standIn.setHandler('POST /v1/prepare', (_req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: 'cancelled',
      isBadSource: false,
      sourceOnly: false,
      episodeOnly: false,
      reason: 'cancelled',
    }));
  });
  await assert.rejects(
    () => captureLogs(() => b.prepare(baseSource, { lane: 'blocking' })),
    (err: unknown) => err instanceof PrepareCancelledError && !isSourceFailure(err),
  );

  // 5. AbortSignal during in-flight prepare triggers DELETE /v1/jobs/{id} and PrepareCancelledError
  let deleteCalled!: () => void;
  const deleted = new Promise<string>(resolve => { deleteCalled = () => resolve(deletedId); });
  let deletedId = '';
  let prepareEntered!: () => void;
  const entered = new Promise<void>(r => { prepareEntered = r; });

  standIn.setHandler('POST /v1/prepare', (_req, res) => {
    prepareEntered();
    res.on('close', () => {});
  });
  standIn.setHandler('DELETE /v1/jobs/', (_req, res) => {
    res.writeHead(204);
    res.end();
  });
  const ac = new AbortController();
  let jobId = '';
  const pending = captureLogs(() => b.prepare(baseSource, { lane: 'blocking',
    stop: ac.signal,
    onJob: id => {
      jobId = id;
      standIn.setHandler(`DELETE /v1/jobs/${id}`, (_req, res) => {
        deletedId = id;
        res.writeHead(204);
        res.end();
        deleteCalled();
      });
    },
  }));
  await entered;
  ac.abort();
  await assert.rejects(pending, (err: unknown) => err instanceof PrepareCancelledError);
  assert.equal(await deleted, jobId);
});

test('a press raises the job under way, also one the Reactor does not know yet, and a job asked for after the press begins raised', async () => {
  const b = makeBackend();
  const source = { nzbUrl: nzbServer.url('raise'), title: 'Raise.Me.2026', indexerName: 'MockIndexer' };
  const press = new AbortController();
  let entered!: () => void;
  const underWay = new Promise<void>(r => { entered = r; });
  let answer!: () => void;
  standIn.setHandler('POST /v1/prepare', (_req, res, raw) => {
    answer = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ fileId: 'fid-raise', key: JSON.parse(raw).key, name: 'Raise.Me.2026.mkv', size: 1000, mime: 'video/x-matroska', archiveKind: 'plain' }));
    };
    entered();
  });
  let jobId = '';
  let refusals = 2;
  const pending = captureLogs(() => b.prepare(source, {
    lane: 'background',
    pressed: press.signal,
    onJob: id => {
      jobId = id;
      standIn.setHandler(`POST /v1/jobs/${id}/raise`, (_req, res) => {
        if (refusals-- > 0) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'no such job', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'unknown_job' }));
          return;
        }
        res.writeHead(204);
        res.end();
        answer();
      });
    },
  }));
  await underWay;
  press.abort();
  await pending;
  const raises = () => standIn.calls.filter(c => c.method === 'POST' && c.url.endsWith('/raise'));
  assert.deepEqual(raises().map(c => c.url), Array(3).fill(`/v1/jobs/${jobId}/raise`), 'asked again until the Reactor knows the job, and then no more');

  standIn.calls.length = 0;
  standIn.setHandler('POST /v1/prepare', (_req, res, raw) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ fileId: 'fid-raise', key: JSON.parse(raw).key, name: 'x.mkv', size: 1000, mime: 'video/x-matroska', archiveKind: 'plain' })); });
  await captureLogs(() => b.check!(source, { lane: 'background', pressed: press.signal }));
  assert.equal(standIn.calls.find(c => c.url === '/v1/prepare')?.json.lane, 'blocking');
  assert.equal(raises().length, 0);
});

test('GET /v1/prepared, HEAD stillPrepared, GET probe, DELETE cancel, health, live, notices, login-test, cache/clear, mediaRequest', async () => {
  const b = makeBackend();
  const source = { nzbUrl: nzbServer.url('lookup'), title: 'Prepared.Film.2026', indexerName: 'MockIndexer' };
  const key = preparedKey(source);

  // findPrepared 404 -> null
  assert.equal(await b.findPrepared(source), null);

  // findPrepared 200 -> PreparedVideo
  standIn.setHandler('GET /v1/prepared', (req, res) => {
    const q = new URL(req.url ?? '/', 'http://localhost').searchParams.get('key');
    if (q !== key) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      fileId: 'fid-42',
      key,
      name: 'Prepared.Film.2026.mkv',
      size: 4_000_000,
      mime: 'video/x-matroska',
      durationSec: 5400,
      archiveKind: 'plain',
      libraryHit: true,
      timings: { parseMs: 0, gateMs: 0, archiveMs: 0, durationMs: 0, totalMs: 0 },
    }));
  });
  const hit = await b.findPrepared(source);
  assert.deepEqual(hit, { nzoId: 'fid-42', videoPath: 'fid-42', videoSize: 4_000_000, offered: ['Prepared.Film.2026.mkv'] });

  // stillPrepared (HEAD /v1/stream/{fileId})
  standIn.setHandler('HEAD /v1/stream/fid-42', (_req, res) => {
    res.writeHead(200, { 'Accept-Ranges': 'bytes', 'Content-Length': '4000000' });
    res.end();
  });
  assert.equal(await b.stillPrepared('fid-42'), true);
  assert.equal(await b.stillPrepared('missing-fid'), false);

  // probe (206 populates videoSize; 404 missing_articles is bad Source; 404 unknown_file is not bad Source)
  standIn.setHandler('GET /v1/stream/fid-42', (req, res) => {
    assert.equal(req.headers.range, 'bytes=0-0');
    res.writeHead(206, { 'Content-Range': 'bytes 0-0/4000000', 'Content-Length': '1' });
    res.end(Buffer.from([0x1a]));
  });
  const probeTarget = { nzoId: 'fid-42', videoPath: 'fid-42', videoSize: 0 };
  await b.probe(probeTarget);
  assert.equal(probeTarget.videoSize, 4_000_000);

  standIn.setHandler('GET /v1/stream/fid-bad', (_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'first byte missing', isBadSource: true, sourceOnly: false, episodeOnly: false, reason: 'missing_articles' }));
  });
  await assert.rejects(() => b.probe({ nzoId: '1', videoPath: 'fid-bad', videoSize: 0 }), err => isSourceFailure(err));

  standIn.setHandler('GET /v1/stream/fid-gone', (_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown file', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'unknown_file' }));
  });
  await assert.rejects(() => b.probe({ nzoId: '1', videoPath: 'fid-gone', videoSize: 0 }), err => !isSourceFailure(err));

  // cancel
  await b.cancel('job-99');
  assert.ok(standIn.calls.some(c => c.method === 'DELETE' && c.url === '/v1/jobs/job-99'));

  // health, status, live
  const health = await b.health();
  assert.equal(health?.configured, true);
  assert.equal(health?.pool.open, 4);
  assert.equal((await b.reactorHealth())?.playback, 15);
  assert.equal(health?.providers[0].id, 'p1');
  const status = await b.status();
  assert.equal(status.ok, true);
  assert.equal(status.httpStatus, 200);
  const live = await b.live();
  assert.equal(live?.copies[0].id, 'file-1');

  // login-test (verifyTls camelCase + secret redaction)
  standIn.setHandler('POST /v1/login-test', (_req, res, raw) => {
    const body = JSON.parse(raw);
    assert.equal(body.verifyTls, false);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 481, message: `bad pass ${body.password} on ${body.host}` }));
  });
  const login = await b.loginTest({
    host: 'news.secret-login.example',
    port: 563,
    useTLS: true,
    username: 'u-secret',
    password: 'p-secret-value',
    verifyTlsCertificates: false,
  });
  assert.equal(login.ok, false);
  assert.equal(login.code, 481);
  assert.ok(!login.message.includes('p-secret-value'), 'password redacted from loginTest message');
  assert.ok(!login.message.includes('news.secret-login.example'), 'host redacted from loginTest message');

  // cache/clear (scope: cache & scope: all)
  assert.deepEqual(await b.clearCache('cache'), { scope: 'cache', freedBytes: 2_097_152 });
  assert.deepEqual(await b.clearCache('all'), { scope: 'all', freedBytes: 9_437_184 });

  // mediaRequest
  const mr = b.mediaRequest('fid-42');
  assert.equal(mr.socketPath, standIn.socketPath);
  assert.equal(mr.url.pathname, '/v1/stream/fid-42');

  // notices NDJSON stream
  const received: DistributorNotice[] = [];
  let gotTwo!: () => void;
  const twoReceived = new Promise<void>(r => { gotTwo = r; });
  const off = b.onNotice(n => {
    received.push(n);
    if (received.length === 2) gotTwo();
  });
  await standIn.waitForNotices();
  standIn.emitNotice({ type: 'hole', copy: 'fid-42', missing: 1, at: 5, of: 100 });
  standIn.emitNotice({ type: 'big_hole', copy: 'fid-42', missing: 8, at: 10, of: 100 });
  await twoReceived;
  off();
  await b.stop();
  assert.deepEqual(received, [
    { type: 'hole', copy: 'fid-42', missing: 1, at: 5, of: 100 },
    { type: 'big_hole', copy: 'fid-42', missing: 8, at: 10, of: 100 },
  ]);
});

test('spawns executable binary with required -socket, -data, -cache flags and stops cleanly on stdin close', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reactor-bin-'));
  const dataDir = path.join(tmp, 'reactor-catalog');
  const cacheDir = path.join(tmp, 'reactor-cache');
  const argvFile = path.join(tmp, 'argv.json');
  const fakeBin = path.join(tmp, 'kaiju-distributor');

  fs.writeFileSync(fakeBin, `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const sock = flag('-socket');
const data = flag('-data');
const cache = flag('-cache');
if (!sock || !data || !cache) { console.error('missing flags'); process.exit(2); }
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({
  args,
  dataExists: fs.existsSync(data),
  cacheExists: fs.existsSync(cache),
  dataMode: fs.statSync(data).mode & 0o777,
  cacheMode: fs.statSync(cache).mode & 0o777,
  envKeys: Object.keys(process.env).sort(),
  tz: process.env.TZ ?? null,
  rustLog: process.env.RUST_LOG ?? null,
}));
const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/v1/notices') { res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }); res.flushHeaders(); return; }
  if (req.method === 'POST' && req.url === '/v1/config') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ providers: 1, connections: 20 })); return; }
  if (req.method === 'GET' && req.url === '/v1/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ configured: true, pool: { plan: 20, open: 1, busy: 0 }, providers: [], playing: false, copies: 0 })); return; }
  res.writeHead(404); res.end();
});
server.listen(sock, () => {
  process.stdout.write('ready\\n🧭 Distributor: ready\\n');
});
process.stdin.resume();
process.stdin.on('end', () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`, { mode: 0o755 });

  const parentSecrets: Record<string, string> = {
    TMDB_API_KEY: 'parent-tmdb-secret',
    TVDB_API_KEY: 'parent-tvdb-secret',
    TVDB_PIN: '9999',
    JWT_SECRET: 'parent-jwt-secret',
    INDEXER_API_KEY: 'parent-indexer-secret',
    CUSTOM_SERVICE_PASSWORD: 'parent-custom-password',
    CUSTOM_AUTH_TOKEN: 'parent-auth-token',
    HTTP_PROXY: 'http://proxy-user:proxy-secret@127.0.0.1:8080',
  };
  const savedEnv = new Map<string, string | undefined>();
  for (const k of [...Object.keys(parentSecrets), 'TZ', 'RUST_LOG']) savedEnv.set(k, process.env[k]);
  Object.assign(process.env, parentSecrets, { TZ: 'UTC', RUST_LOG: 'warn' });

  const b = createKaijuBackend({
    binPath: fakeBin,
    dataDir,
    cacheDir,
    getProviders: sampleProviders,
  });

  try {
    const logged = await captureLogs(async () => {
      b.start();
      assert.equal(await b.configure(), '');
      const health = await b.health();
      assert.equal(health?.configured, true);
      assert.ok(b.socketPath()?.endsWith('control.sock'));
    });
    assert.ok(logged.includes('🧭 Distributor: ready'), 'emits exact readiness log line');

    const recorded = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
    assert.deepEqual(recorded.args, ['-socket', b.socketPath(), '-data', dataDir, '-cache', cacheDir]);
    assert.equal(recorded.dataExists, true, '-data directory created before launch');
    assert.equal(recorded.cacheExists, true, '-cache directory created before launch');
    assert.equal(recorded.dataMode, 0o700, '-data directory created with 0700 mode');
    assert.equal(recorded.cacheMode, 0o700, '-cache directory created with 0700 mode');
    for (const secretKey of Object.keys(parentSecrets)) {
      assert.ok(!recorded.envKeys.includes(secretKey), `child env must not inherit ${secretKey}`);
    }
    assert.equal(recorded.tz, 'UTC', 'child env preserves TZ');
    assert.equal(recorded.rustLog, 'warn', 'child env preserves RUST_LOG');
    assert.equal(resolveReactorBin(fakeBin), fakeBin);
  } finally {
    await b.stop();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the Reactor\'s connection dropping is a failure in its own words, never a player\'s leaving, and no bad Source', async () => {
  const b = makeBackend();
  // What the player's route reads as the player gone (isClientDisconnect, src/play/streamHandler.ts): nobody is answered.
  const saysReactor = (err: NodeJS.ErrnoException) => {
    assert.match(err.message, /^the Yamata Reactor/);
    assert.doesNotMatch(`${err.code ?? ''} ${err.message}`, /ECONNRESET|ECONNABORTED|PREMATURE_CLOSE|aborted/);
    assert.equal(isSourceFailure(err), false);
    return true;
  };
  const drop: RouteHandler = req => { req.socket.destroy(); };
  const cutShort: RouteHandler = (req, res) => { res.writeHead(200, { 'Content-Length': '100' }); res.write('{', () => req.socket.destroy()); };
  standIn.setHandler('GET /v1/stream/fid-drop', drop);
  await assert.rejects(b.probe({ nzoId: '1', videoPath: 'fid-drop', videoSize: 0 }), saysReactor);
  const source = { nzbUrl: nzbServer.url('dropped'), title: 'Dropped.2026', indexerName: 'MockIndexer' };
  for (const handler of [drop, cutShort]) {
    standIn.setHandler('POST /v1/prepare', handler);
    await captureLogs(() => assert.rejects(b.prepare(source, { lane: 'blocking' }), saysReactor));
  }
});

test('POST /v1/prepare sends release.indexer only when indexerName is text', async () => {
  const { configData } = await import('../../src/config/index.ts');
  const prev = configData.indexers;
  configData.indexers = [...prev, { name: 123 as unknown as string, url: nzbServer.url('odd-idx'), apiKey: 'k', enabled: true, local: true }];
  standIn.setHandler('POST /v1/prepare', (_req, res, body) => {
    const parsed = JSON.parse(body);
    if (parsed.release?.indexer !== undefined && typeof parsed.release.indexer !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid type: expected a string', reason: 'bad_request' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ fileId: 'fid-odd', name: 'Odd.Indexer.2026.mkv', size: 1000, mime: 'video/x-matroska', cached: false, offered: ['Odd.Indexer.2026.mkv'] }));
  });
  try {
    const b = makeBackend();
    const source = { nzbUrl: nzbServer.url('odd-idx'), title: 'Odd.Indexer.2026', indexerName: 123 as unknown as string };
    let prepared: Awaited<ReturnType<typeof b.prepare>> | undefined;
    await captureLogs(async () => { prepared = await b.prepare(source, { lane: 'blocking' }); });
    assert.equal(prepared?.videoPath, 'fid-odd');
    const call = standIn.calls.find(c => c.method === 'POST' && c.url === '/v1/prepare');
    assert.ok(call, 'POST /v1/prepare was sent');
    assert.equal('indexer' in call.json.release, false, JSON.stringify(call.json.release));
  } finally {
    configData.indexers = prev;
  }
});
