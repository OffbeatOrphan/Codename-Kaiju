// Slim :1337 /play/v doorway for the Yamata Reactor backend against a real Unix-socket stand-in:
// GET/HEAD, Range, _norange=1, Biome check + forwarding, playingFile.ts keep-awake, and startup
// _fb Regeneration redirects (404 missing_articles vs 404 unknown_file vs 503 provider_unavailable vs 503 busy).
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/kaiju-play-doorway.test.ts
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
import { assertBytes } from '../integration/parity/bytes.mjs';

const redirected = redirectConfigDir('ck-kaiju-doorway-');

const { configData, PLAYING_FILE } = await import('../../src/config/index.ts');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { mountPlayerLinks } = await import('../../src/addon/stremioRoutes.ts');
const { decodeTileEnvelope, encodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');
const { videoBeingSent } = await import('../../src/play/playingFile.ts');
const { remember, recall, clearReadyCache, forgetDeadSources } = await import('../../src/play/sourceMemory.ts');
const { clearVideoPathBroken, isVideoPathBroken } = await import('../../src/play/streamCache.ts');

const test = (name: string, fn: (t: TestContext) => Promise<void> | void) =>
  nodeTest(name, { timeout: 20_000 }, fn);

const MEDIA = Buffer.alloc(64, 0);
for (let i = 0; i < MEDIA.length; i++) MEDIA[i] = i;

interface SeenStreamReq {
  method: string;
  url: string;
  range?: string;
}

type StreamOverride = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function startStreamSocket() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-doorway-sock-'));
  const socketPath = path.join(dir, 'control.sock');
  const seen: SeenStreamReq[] = [];
  let override: StreamOverride | null = null;

  const server = http.createServer((req, res) => {
    if (req.url === '/v1/notices') { res.writeHead(200).flushHeaders(); return; } // asked for as a video plays
    seen.push({ method: req.method ?? 'GET', url: req.url ?? '/', range: req.headers.range });
    if (override) {
      override(req, res);
      return;
    }
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    const noRange = parsed.searchParams.get('_norange') === '1';
    const rangeHeader = noRange ? undefined : req.headers.range;
    const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader ?? '');
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), MEDIA.length - 1) : MEDIA.length - 1;
      const slice = MEDIA.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'video/x-matroska',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${MEDIA.length}`,
        'Content-Length': String(slice.length),
        ETag: '"reactor-etag-1"',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(slice);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/x-matroska',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(MEDIA.length),
      ETag: '"reactor-etag-1"',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(MEDIA);
  });

  await new Promise<void>(r => server.listen(socketPath, r));
  return {
    socketPath,
    seen,
    setOverride(fn: StreamOverride | null) { override = fn; },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let sock: Awaited<ReturnType<typeof startStreamSocket>>;
let appServer: http.Server;
let baseUrl = '';
let savedBackendEnv: string | undefined;

before(async () => {
  savedBackendEnv = process.env.BACKEND_ID;
  const app = express();
  // As server.ts mounts it: the install key is checked before any player address is reached.
  mountPlayerLinks(app, {
    meta: { manifest: { id: 'a', name: 'A' }, resolveBaseUrl: () => baseUrl, getContext: () => undefined, profileNameOf: () => undefined },
    addon: { manifest: () => ({ id: 'a' }), streams: async () => ({ streams: [] }) },
    playRoutes: createPlayStreamRoutes({ config: configData as any, handleStream: async () => {} }),
    validateManifestKey: (req, res, next) => { if (req.params.manifestKey === 'biome-alpha') next(); else res.status(404).json({ error: 'Not found' }); },
    rememberPlayerAddressOf: (_req, _res, next) => next(),
    contextMiddleware: () => (_req, _res, next) => next(),
  });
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
  sock = await startStreamSocket();
  setKaijuBackendForTests(createKaijuBackend({ socketPath: sock.socketPath }));
  clearReadyCache();
  forgetDeadSources();
});

afterEach(async () => {
  await sock.close();
  setKaijuBackendForTests(null);
  delete process.env.BACKEND_ID;
});

test('GET, Range 206, _norange=1, HEAD, and Biome validation/forwarding over control.sock', async () => {
  // 1. Invalid Biome is refused 404 without touching control.sock
  const denied = await fetch(`${baseUrl}/biome-unknown/play/v?path=file-1`);
  assert.equal(denied.status, 404);
  assert.equal(sock.seen.length, 0);

  // 2. Full GET forwards biome query param and streams exact bytes + headers
  const full = await fetch(`${baseUrl}/biome-alpha/play/v?path=file-1`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/x-matroska');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('etag'), '"reactor-etag-1"');
  assertBytes(Buffer.from(await full.arrayBuffer()), MEDIA);
  assert.equal(sock.seen[0].method, 'GET');
  assert.equal(sock.seen[0].url, '/v1/stream/file-1?biome=biome-alpha');

  // 3. Range GET forwards Range and returns 206 + exact slice
  const partial = await fetch(`${baseUrl}/biome-alpha/play/v?path=file-1`, { headers: { Range: 'bytes=10-25' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 10-25/64');
  assertBytes(Buffer.from(await partial.arrayBuffer()), MEDIA.subarray(10, 26));
  assert.equal(sock.seen[1].range, 'bytes=10-25');

  // 4. _norange=1 drops Range header AND forwards _norange=1 to control.sock
  const norange = await fetch(`${baseUrl}/biome-alpha/play/v?path=file-1&_norange=1`, { headers: { Range: 'bytes=10-25' } });
  assert.equal(norange.status, 200);
  assertBytes(Buffer.from(await norange.arrayBuffer()), MEDIA);
  assert.equal(sock.seen[2].range, undefined);
  assert.equal(sock.seen[2].url, '/v1/stream/file-1?biome=biome-alpha&_norange=1');

  // 5. HEAD forwards HEAD to control.sock and leaves playingFile untouched
  const head = await fetch(`${baseUrl}/biome-alpha/play/v?path=file-1`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '64');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(sock.seen[3].method, 'HEAD');
  assert.equal(videoBeingSent(), false);
  assert.equal(fs.existsSync(PLAYING_FILE), false);
});

test('playingFile.ts keep-awake stays active during GET stream and cleans up on end', async () => {
  let releaseStream!: () => void;
  const gate = new Promise<void>(r => { releaseStream = r; });
  let firstChunkSent!: () => void;
  const sentFirst = new Promise<void>(r => { firstChunkSent = r; });

  sock.setOverride((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': '64', 'Accept-Ranges': 'bytes' });
    res.write(MEDIA.subarray(0, 16), () => firstChunkSent());
    void gate.then(() => res.end(MEDIA.subarray(16)));
  });

  const resp = await fetch(`${baseUrl}/biome-alpha/play/v?path=file-awake`);
  assert.equal(resp.status, 200);
  await sentFirst;
  assert.equal(videoBeingSent(), true, 'videoSending is active while stream is open');
  assert.equal(fs.existsSync(PLAYING_FILE), true, 'playing file exists on disk while streaming');

  releaseStream();
  const received = Buffer.from(await resp.arrayBuffer());
  assertBytes(received, MEDIA);
  // Wait for server response finish/close cleanup
  await new Promise<void>(resolve => {
    const check = () => (videoBeingSent() ? setImmediate(check) : resolve());
    check();
  });
  assert.equal(videoBeingSent(), false, 'videoSending cleared after stream finished');
  assert.equal(fs.existsSync(PLAYING_FILE), false, 'playing file removed after stream finished');
});

test('a player that leaves before the Reactor answered ends the Reactor\'s stream and the keep-awake at once', async () => {
  let asked!: () => void, left!: () => void;
  const reached = new Promise<void>(r => { asked = r; });
  const closed = new Promise<void>(r => { left = r; });
  sock.setOverride((_req, res) => { res.once('close', left); asked(); }); // never answers: the first piece is still on its way
  const player = new AbortController();
  const gone = fetch(`${baseUrl}/biome-alpha/play/v?path=fid-left`, { signal: player.signal }).then(() => assert.fail('it answered'), () => {});
  await reached;
  assert.equal(videoBeingSent(), true);
  player.abort();
  await gone;
  await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error('the Reactor still reads for nobody')), 3000).unref())]);
  while (videoBeingSent()) await new Promise(r => setImmediate(r));
  assert.equal(fs.existsSync(PLAYING_FILE), false);
  assert.equal(isVideoPathBroken('fid-left'), false, 'the video is not at fault');
});

test('startup _fb Regeneration redirects distinguish 404 missing_articles, 404 unknown_file, 503 provider_unavailable, 503 busy, and block open redirects', async () => {
  const fbEnvelope = encodeTileEnvelope({ ref: 'ref-1', rc: 1, ci: 2 });
  const fb = `/biome-alpha/play/stream/movie.mkv?t=${fbEnvelope}`;

  // 1. 404 missing_articles (bad Source): marks dead + redirects to _fb with rc++, ci unchanged, _norange=1
  const badSrc = { nzbUrl: 'http://indexer.example/bad.nzb', title: 'Bad.Movie.2026' };
  remember({ source: badSrc, ready: { nzoId: '1', videoPath: 'fid-missing', videoSize: 64 } });
  sock.setOverride((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'first byte missing', isBadSource: true, sourceOnly: false, episodeOnly: false, reason: 'missing_articles' }));
  });
  let resMissing!: Response;
  await captureLogs(async () => {
    resMissing = await fetch(`${baseUrl}/biome-alpha/play/v?path=fid-missing&_fb=${encodeURIComponent(fb)}`, { redirect: 'manual' });
  });
  assert.equal(resMissing.status, 302);
  const locMissing = new URL(resMissing.headers.get('location')!);
  assert.equal(locMissing.searchParams.get('_norange'), '1');
  assert.deepEqual(decodeTileEnvelope(locMissing.searchParams.get('t')!), { ref: 'ref-1', rc: 2, ci: 2 });
  assert.ok(recall(badSrc).dead, '404 missing_articles marks Source dead');
  assert.equal(isVideoPathBroken('fid-missing'), true);

  // 2. 404 unknown_file (not bad): evicts ready without marking dead + redirects to _fb with rc++, ci unchanged
  const goneSrc = { nzbUrl: 'http://indexer.example/gone.nzb', title: 'Gone.Movie.2026' };
  remember({ source: goneSrc, ready: { nzoId: '2', videoPath: 'fid-unknown', videoSize: 64 } });
  sock.setOverride((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown file', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'unknown_file' }));
  });
  let resUnknown!: Response;
  await captureLogs(async () => {
    resUnknown = await fetch(`${baseUrl}/biome-alpha/play/v?path=fid-unknown&_fb=${encodeURIComponent(fb)}`, { redirect: 'manual' });
  });
  assert.equal(resUnknown.status, 302);
  const locUnknown = new URL(resUnknown.headers.get('location')!);
  assert.equal(locUnknown.searchParams.get('_norange'), '1');
  assert.deepEqual(decodeTileEnvelope(locUnknown.searchParams.get('t')!), { ref: 'ref-1', rc: 2, ci: 2 });
  assert.equal(recall(goneSrc).dead, undefined, '404 unknown_file never marks Source dead');
  assert.equal(recall(goneSrc).ready, undefined, '404 unknown_file evicts stale ready entry');

  // 3. 503 provider_unavailable: evicts without marking dead + redirects with rc++ AND ci++
  const provSrc = { nzbUrl: 'http://indexer.example/prov.nzb', title: 'Prov.Movie.2026' };
  remember({ source: provSrc, ready: { nzoId: '3', videoPath: 'fid-prov', videoSize: 64 } });
  sock.setOverride((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'provider down', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'provider_unavailable' }));
  });
  let resProv!: Response;
  await captureLogs(async () => {
    resProv = await fetch(`${baseUrl}/biome-alpha/play/v?path=fid-prov&_fb=${encodeURIComponent(fb)}`, { redirect: 'manual' });
  });
  assert.equal(resProv.status, 302);
  const locProv = new URL(resProv.headers.get('location')!);
  assert.equal(locProv.searchParams.get('_norange'), '1');
  assert.deepEqual(decodeTileEnvelope(locProv.searchParams.get('t')!), { ref: 'ref-1', rc: 2, ci: 3 });
  assert.equal(recall(provSrc).dead, undefined);

  // 4. 503 busy: returns 503 directly, never marks dead or broken
  clearVideoPathBroken('fid-busy');
  const busySrc = { nzbUrl: 'http://indexer.example/busy.nzb', title: 'Busy.Movie.2026' };
  remember({ source: busySrc, ready: { nzoId: '4', videoPath: 'fid-busy', videoSize: 64 } });
  sock.setOverride((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'stream limit reached', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'busy' }));
  });
  const resBusy = await fetch(`${baseUrl}/biome-alpha/play/v?path=fid-busy&_fb=${encodeURIComponent(fb)}`, { redirect: 'manual' });
  assert.equal(resBusy.status, 503);
  assert.equal(recall(busySrc).dead, undefined);
  assert.equal(isVideoPathBroken('fid-busy'), false);

  // 5. Open-redirect protection: //evil.example is refused, not redirected
  sock.setOverride((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown file', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'unknown_file' }));
  });
  const resEvil = await fetch(`${baseUrl}/biome-alpha/play/v?path=fid-evil&_fb=${encodeURIComponent('//evil.example/steal')}`, { redirect: 'manual' });
  assert.equal(resEvil.status, 404);
  assert.equal(resEvil.headers.get('location'), null);
});

test('a file path that climbs out of its folder is refused and never reaches the Reactor', async () => {
  for (const bad of ['../../etc/passwd', '/movies/../../x.mkv', 'movies\\..\\x.mkv']) {
    const res = await fetch(`${baseUrl}/biome-alpha/play/v?path=${encodeURIComponent(bad)}`);
    await res.arrayBuffer();
    assert.equal(res.status, 400, bad);
  }
  assert.deepEqual(sock.seen, [], 'the Reactor was asked for nothing');
});

test('resolveBaseUrl and /play/v _fb validation clamp X-Forwarded-Proto, reject hostile Host headers, and restrict _fb to the current Biome stream path', async () => {
  const { resolveBaseUrl } = await import('../../src/utils/urlHelpers.ts');

  // Stand up an Express app with `trust proxy = 1` matching src/server.ts:81.
  const proxyApp = express();
  proxyApp.set('trust proxy', 1);
  mountPlayerLinks(proxyApp, {
    meta: { manifest: { id: 'a', name: 'A' }, resolveBaseUrl, getContext: () => undefined, profileNameOf: () => undefined },
    addon: { manifest: () => ({ id: 'a' }), streams: async () => ({ streams: [] }) },
    playRoutes: createPlayStreamRoutes({ config: configData as any, handleStream: async () => {} }),
    validateManifestKey: (req, res, next) => {
      if (req.params.manifestKey === 'biome-alpha') next();
      else res.status(404).json({ error: 'Not found' });
    },
    rememberPlayerAddressOf: (_req, _res, next) => next(),
    contextMiddleware: () => (_req, _res, next) => next(),
  });
  const proxySrv = http.createServer(proxyApp);
  await new Promise<void>(r => proxySrv.listen(0, '127.0.0.1', r));
  const proxyPort = (proxySrv.address() as AddressInfo).port;

  sock.setOverride((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unknown file', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'unknown_file' }));
  });

  /** Raw HTTP request helper so we can send arbitrary Host and X-Forwarded-Proto headers that fetch() forbids setting. */
  const rawGet = (reqPath: string, headers: Record<string, string>) =>
    new Promise<{ status: number; location: string | undefined }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: reqPath, headers }, res => {
        res.resume();
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          location: typeof res.headers.location === 'string' ? res.headers.location : undefined,
        }));
      });
      req.on('error', reject);
      req.end();
    });

  const savedBaseEnv = process.env.BASE_URL;
  delete process.env.BASE_URL;
  try {
    const validFb = `/biome-alpha/play/stream/movie.mkv?t=${encodeTileEnvelope({ ref: 'ref-m03', rc: 0, ci: 0 })}`;

    // 1. Spoofed X-Forwarded-Proto schemes (`javascript`, `data`, `ftp`) are clamped to `http`, while `https` is honored.
    await captureLogs(async () => {
      const jsProto = await rawGet(`/biome-alpha/play/v?path=fid-p1&_fb=${encodeURIComponent(validFb)}`, {
        Host: 'kaiju.local:1337',
        'X-Forwarded-Proto': 'javascript',
      });
      assert.equal(jsProto.status, 302);
      assert.ok(jsProto.location?.startsWith('http://kaiju.local:1337/biome-alpha/play/stream/movie.mkv?'), `got ${jsProto.location}`);

      const httpsProto = await rawGet(`/biome-alpha/play/v?path=fid-p2&_fb=${encodeURIComponent(validFb)}`, {
        Host: '[::1]:8443',
        'X-Forwarded-Proto': 'https',
      });
      assert.equal(httpsProto.status, 302);
      assert.ok(httpsProto.location?.startsWith('https://[::1]:8443/biome-alpha/play/stream/movie.mkv?'), `got ${httpsProto.location}`);
    });

    // 2. Malformed / credential-bearing Host headers never throw 500 or inject userinfo/paths; fall back to localhost.
    await captureLogs(async () => {
      for (const badHost of ['victim@evil.example', 'evil.example/path', 'evil.example\\path', 'evil.example:99999', 'evil.example:0', '[not-ipv6]']) {
        const got = await rawGet(`/biome-alpha/play/v?path=fid-host&_fb=${encodeURIComponent(validFb)}`, { Host: badHost });
        assert.equal(got.status, 302, `Host: ${badHost} must not 500`);
        assert.ok(got.location?.startsWith('http://localhost/biome-alpha/play/stream/movie.mkv?'), `Host: ${badHost} -> ${got.location}`);
      }
    });

    // 3. Hostile _fb values (backslash normalization, control chars, other routes, other Biomes, traversal) are refused (404, no Location).
    for (const badFb of [
      '/\\evil.example',
      '/\n/evil.example',
      '/\t/evil.example',
      '/configure',
      '/api/status',
      '/biome-other/play/stream/movie.mkv',
      '/stremio/biome-alpha/play/stream/movie.mkv', // request came on /biome-alpha/play, not /stremio/biome-alpha/play
      '/biome-alpha/play/stream/../../configure',
      '/biome-alpha/play/stream/..%2f..%2fconfigure',
      '/biome-alpha/play/stream-evil',
    ]) {
      const got = await rawGet(`/biome-alpha/play/v?path=fid-badfb&_fb=${encodeURIComponent(badFb)}`, { Host: '127.0.0.1:1337' });
      assert.equal(got.status, 404, `_fb=${JSON.stringify(badFb)} must not redirect`);
      assert.equal(got.location, undefined, `_fb=${JSON.stringify(badFb)} must emit no Location`);
    }

    // 4. Valid /stremio/:manifestKey/play/v with matching /stremio/:manifestKey/play/stream... redirects cleanly.
    await captureLogs(async () => {
      const stremioFb = `/stremio/biome-alpha/play/stream/play-entry?t=${encodeTileEnvelope({ ref: 'ref-s', rc: 0, ci: 0 })}`;
      const okStremio = await rawGet(`/stremio/biome-alpha/play/v?path=fid-ok&_fb=${encodeURIComponent(stremioFb)}`, { Host: '192.168.1.20:1337' });
      assert.equal(okStremio.status, 302);
      assert.ok(okStremio.location?.startsWith('http://192.168.1.20:1337/stremio/biome-alpha/play/stream/play-entry?'), `got ${okStremio.location}`);
    });
  } finally {
    if (savedBaseEnv === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = savedBaseEnv;
    proxySrv.closeAllConnections();
    await new Promise<void>(r => proxySrv.close(() => r()));
  }
});
