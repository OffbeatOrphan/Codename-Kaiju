// What keeps a TV's player going on /play/v while the Yamata Reactor sends the video: a whole-file request ends
// when the player asks for parts, one film has at most 6 streams, a stale Range starts over from byte 0, and 200 and
// 206 are never mixed up. Through the routes as server.ts mounts them, against a stand-in on a real Unix socket.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/safeguard-2-player-guards.test.ts
import { after, afterEach, before, beforeEach, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';
import { until } from './stand-in-reactor.ts';
import { assertBytes } from '../integration/parity/bytes.mjs';

const redirected = redirectConfigDir('ck-player-guards-');

const { configData } = await import('../../src/config/index.ts');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { mountPlayerLinks } = await import('../../src/addon/stremioRoutes.ts');
const { encodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');
const { videoBeingSent } = await import('../../src/play/playingFile.ts');
const { clearVideoPathBroken, isVideoPathBroken } = await import('../../src/play/streamCache.ts');

const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);

const SIZE = 64;
const MEDIA = Buffer.from(Array.from({ length: SIZE }, (_, i) => i));

type Answer = (req: http.IncomingMessage, res: http.ServerResponse) => void;
interface Asked { method: string; file: string; range?: string; closed: boolean; finish: () => void }

/** The bytes of a good Range as the Reactor reads it, or null: none, or one that starts past the end. */
function part(range: string | undefined): { start: number; end: number } | null {
  const m = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
  if (!m || Number(m[1]) >= SIZE) return null;
  return { start: Number(m[1]), end: m[2] ? Math.min(Number(m[2]), SIZE - 1) : SIZE - 1 };
}

/** A stand-in Reactor. It answers as distributor/rust/CONTRACT.md says, or as `answer` does. With `hold` it sends the
 *  first byte of each video and the rest at `finish()`. */
async function startReactor() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-guards-sock-'));
  const socketPath = path.join(dir, 'control.sock');
  const asked: Asked[] = [];
  const how: { hold: boolean; answer?: Answer } = { hold: false };
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/notices') { res.writeHead(200).flushHeaders(); return; }
    const file = new URL(req.url ?? '/', 'http://x').pathname.split('/').pop() ?? '';
    const one: Asked = { method: req.method ?? '', file, range: req.headers.range, closed: false, finish: () => {} };
    asked.push(one);
    res.once('close', () => { one.closed = true; });
    if (how.answer) { how.answer(req, res); return; }
    const p = part(req.headers.range);
    const body = p ? MEDIA.subarray(p.start, p.end + 1) : MEDIA;
    res.writeHead(p ? 206 : 200, {
      'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': String(body.length),
      ...(p ? { 'Content-Range': `bytes ${p.start}-${p.end}/${SIZE}` } : {}),
    });
    if (req.method === 'HEAD') { res.end(); return; }
    if (!how.hold) { res.end(body); return; }
    res.write(body.subarray(0, 1));
    one.finish = () => res.end(body.subarray(1));
  });
  await new Promise<void>(r => server.listen(socketPath, r));
  return {
    socketPath, asked, how,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let reactor: Awaited<ReturnType<typeof startReactor>>;
let appServer: http.Server;
let base = '';
const savedBackend = process.env.BACKEND_ID;

before(async () => {
  const app = express();
  mountPlayerLinks(app, {
    meta: { manifest: { id: 'a', name: 'A' }, resolveBaseUrl: () => base, getContext: () => undefined, profileNameOf: () => undefined },
    addon: { manifest: () => ({ id: 'a' }), streams: async () => ({ streams: [] }) },
    playRoutes: createPlayStreamRoutes({ config: configData as any, handleStream: async () => {} }),
    validateManifestKey: (_req, _res, next) => next(),
    rememberPlayerAddressOf: (_req, _res, next) => next(),
    contextMiddleware: () => (_req, _res, next) => next(),
  });
  appServer = http.createServer(app);
  await new Promise<void>(r => appServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

after(async () => {
  appServer.closeAllConnections();
  await new Promise<void>(r => appServer.close(() => r()));
  if (savedBackend === undefined) delete process.env.BACKEND_ID; else process.env.BACKEND_ID = savedBackend;
  setKaijuBackendForTests(null);
  redirected.restore();
});

beforeEach(async () => {
  process.env.BACKEND_ID = 'kaiju';
  reactor = await startReactor();
  setKaijuBackendForTests(createKaijuBackend({ socketPath: reactor.socketPath }));
  for (const file of ['film', 'refused']) clearVideoPathBroken(file);
});

afterEach(async () => {
  await reactor.close();
  await until(() => !videoBeingSent(), 'every stream is over, and the computer may sleep');
});

interface Player { status: number; headers: http.IncomingHttpHeaders; body: Buffer; state: 'open' | 'whole' | 'cut' }

/** A player's request, on a connection of its own. `player` changes as the answer comes. */
function ask(file: string, range?: string, more: { method?: string; query?: string } = {}): Player {
  const player: Player = { status: 0, headers: {}, body: Buffer.alloc(0), state: 'open' };
  const cut = () => { if (player.state === 'open') player.state = 'cut'; };
  http.request(`${base}/biome-a/play/v?path=${file}${more.query ?? ''}`, { agent: false, method: more.method ?? 'GET', headers: range ? { Range: range } : {} }, res => {
    player.status = res.statusCode ?? 0;
    player.headers = res.headers;
    res.on('data', (c: Buffer) => { player.body = Buffer.concat([player.body, c]); });
    res.on('end', () => { if (res.complete) player.state = 'whole'; });
    res.on('error', cut);
    res.on('close', cut);
  }).on('error', cut).end();
  return player;
}

/** Asks, and waits until the first byte is there. */
async function playing(file: string, range?: string, query?: string): Promise<Player> {
  const player = ask(file, range, { query });
  await until(() => player.body.length > 0, `the first byte of ${file} ${range ?? 'whole'}`);
  return player;
}

/** Asks, and waits for the whole answer. */
async function answered(file: string, range?: string, more: { method?: string; query?: string } = {}): Promise<Player> {
  const player = ask(file, range, more);
  await until(() => player.state !== 'open', `an answer for ${file} ${range ?? 'whole'}`);
  return player;
}

/** Lets every stream that is still open come to its end; each player's state then. */
async function finished(players: Player[]): Promise<Player['state'][]> {
  for (const one of reactor.asked) one.finish();
  await until(() => players.every(p => p.state !== 'open'), 'every stream ends');
  return players.map(p => p.state);
}

test('a Range ends the open whole-file request of the same video, and no other stream', async () => {
  reactor.how.hold = true;
  const whole = await playing('film');
  const noRange = await playing('film', 'bytes=5-', '&_norange=1');
  const otherFilm = await playing('other');
  assert.deepEqual([whole.status, noRange.status, otherFilm.status], [200, 200, 200]);

  const range = await playing('film', 'bytes=0-');
  await until(() => whole.state === 'cut' && noRange.state === 'cut', 'the given-up downloads end');
  await until(() => reactor.asked[0].closed && reactor.asked[1].closed, 'the Reactor stops reading for them');

  const secondRange = await playing('film', 'bytes=9-');
  const laterWhole = await playing('film');
  assert.deepEqual(await finished([range, secondRange, laterWhole, otherFilm]), ['whole', 'whole', 'whole', 'whole']);
  assert.equal(isVideoPathBroken('film'), false, 'the video is not at fault');
});

test('a HEAD ends no stream', async () => {
  reactor.how.hold = true;
  const whole = await playing('film');
  assert.equal((await answered('film', 'bytes=0-0', { method: 'HEAD' })).status, 206);
  assert.deepEqual(await finished([whole]), ['whole']);
});

test('a request that is given up before the Reactor answered sends the player nowhere', async () => {
  reactor.how.answer = () => {}; // the first piece is still on its way
  const fb = encodeURIComponent(`/biome-a/play/stream/film.mkv?t=${encodeTileEnvelope({ ref: 'r', rc: 0, ci: 0 })}`);
  const waiting = ask('film', undefined, { query: `&_fb=${fb}` });
  await until(() => reactor.asked.length === 1, 'the Reactor is asked');
  reactor.how.answer = undefined;
  assert.equal((await answered('film', 'bytes=0-9')).status, 206);
  await until(() => waiting.state === 'cut' && reactor.asked[0].closed, 'the given-up request ends');
  assert.equal(waiting.status, 0, 'no redirect to another Source');
  assert.equal(isVideoPathBroken('film'), false);
});

for (const [streams, ended] of [[5, 0], [6, 0], [7, 1]] as const) {
  test(`${streams} streams of one video at once: ${ended} ended, the oldest first`, async () => {
    reactor.how.hold = true;
    const otherFilm = await playing('other', 'bytes=0-');
    const players: Player[] = [];
    for (let n = 0; n < streams; n++) players.push(await playing('film', `bytes=${n}-`));
    // Each stream is in the order it was asked for, after the other film's.
    await until(() => reactor.asked.filter(a => a.closed).length === ended, `${ended} ended at the Reactor`);
    const want = players.map((_, n) => (n < ended ? 'cut' : 'whole'));
    assert.deepEqual(await finished([...players, otherFilm]), [...want, 'whole']);
    assert.equal(isVideoPathBroken('film'), false);
  });
}

test('a stream that ended gives its place back', async () => {
  reactor.how.hold = true;
  const first = await playing('film', 'bytes=0-');
  for (let n = 0; n < 5; n++) {
    const next = await playing('film', 'bytes=1-');
    reactor.asked[reactor.asked.length - 1].finish();
    await until(() => next.state === 'whole', 'it ends');
  }
  const rest = [];
  for (let n = 0; n < 5; n++) rest.push(await playing('film', 'bytes=2-'));
  assert.deepEqual(await finished([first, ...rest]), Array(6).fill('whole'));
});

/** Answers 416 to a Range that starts past the end, as a server may (RFC 9110). The Reactor itself sends the whole file. */
const refusesStaleRange: Answer = (req, res) => {
  const p = part(req.headers.range);
  if (req.headers.range && !p) {
    res.writeHead(416, { 'Content-Range': `bytes */${SIZE}`, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'past the end', reason: 'bad_range' }));
    return;
  }
  const body = p ? MEDIA.subarray(p.start, p.end + 1) : MEDIA;
  res.writeHead(p ? 206 : 200, { 'Content-Length': String(body.length), ...(p ? { 'Content-Range': `bytes ${p.start}-${p.end}/${SIZE}` } : {}) });
  res.end(req.method === 'HEAD' ? undefined : body);
};

for (const [server, answer] of [['sends the whole file', undefined], ['answers 416', refusesStaleRange]] as const) {
  for (const [start, status, from] of [[SIZE - 1, 206, SIZE - 1], [SIZE, 200, 0], [SIZE + 1, 200, 0]] as const) {
    test(`a Range from byte ${start} of ${SIZE}, where the Reactor ${server}: ${status} from byte ${from}`, async () => {
      reactor.how.answer = answer;
      for (const method of ['GET', 'HEAD']) {
        const got = await answered('film', `bytes=${start}-`, { method });
        assert.equal(got.status, status, method);
        assert.equal(got.headers['content-range'], status === 206 ? `bytes ${from}-${SIZE - 1}/${SIZE}` : undefined, method);
        assert.equal(got.headers['content-length'], String(SIZE - from), method);
        assert.equal(got.headers['accept-ranges'], 'bytes', method);
        assertBytes(got.body, method === 'HEAD' ? Buffer.alloc(0) : MEDIA.subarray(from));
      }
      assert.equal(isVideoPathBroken('film'), false, 'the candidate is not given up');
    });
  }
}

test('a Reactor that answers 416 without a Range too is asked once more, then the player goes to Regeneration', async () => {
  reactor.how.answer = (_req, res) => { res.writeHead(416); res.end(); };
  const fb = encodeURIComponent(`/biome-a/play/stream/film.mkv?t=${encodeTileEnvelope({ ref: 'r', rc: 0, ci: 0 })}`);
  let got!: Player;
  await captureLogs(async () => { got = await answered('refused', 'bytes=99-', { query: `&_fb=${fb}` }); });
  assert.equal(got.status, 302);
  const next = new URL(got.headers.location!);
  assert.equal(next.searchParams.get('_norange'), '1', 'the next video starts from byte 0');
  assert.deepEqual(reactor.asked.map(a => a.range), ['bytes=99-', undefined]);
});

test('after a switch of candidate, _norange=1 drops a Range that would fit the new video too', async () => {
  for (const method of ['GET', 'HEAD']) {
    const got = await answered('film', 'bytes=10-20', { method, query: '&_norange=1' });
    assert.equal(got.status, 200, method);
    assert.equal(got.headers['content-range'], undefined, method);
    assert.equal(got.headers['content-length'], String(SIZE), method);
    assertBytes(got.body, method === 'HEAD' ? Buffer.alloc(0) : MEDIA);
  }
  assert.deepEqual(reactor.asked.map(a => a.range), [undefined, undefined]);
});

test('without a Range it is 200 and never a Content-Range, whatever the Reactor says; with one it is 206', async () => {
  const says = (status: number): Answer => (req, res) => {
    res.writeHead(status, { 'Content-Length': String(SIZE), 'Content-Range': `bytes 0-${SIZE - 1}/${SIZE}` });
    res.end(req.method === 'HEAD' ? undefined : MEDIA);
  };
  for (const answer of [undefined, says(200), says(206)]) {
    reactor.how.answer = answer;
    for (const method of ['GET', 'HEAD']) {
      const got = await answered('film', undefined, { method });
      assert.equal(got.status, 200, method);
      assert.equal(got.headers['content-range'], undefined, method);
      assert.equal(got.headers['accept-ranges'], 'bytes', method);
      assert.equal(got.headers['content-length'], String(SIZE), method);
      assertBytes(got.body, method === 'HEAD' ? Buffer.alloc(0) : MEDIA);
    }
  }
  reactor.how.answer = undefined;
  for (const [range, start, end] of [['bytes=0-', 0, 63], ['bytes=5-9', 5, 9]] as const) {
    for (const method of ['GET', 'HEAD']) {
      const got = await answered('film', range, { method });
      assert.equal(got.status, 206, `${method} ${range}`);
      assert.equal(got.headers['content-range'], `bytes ${start}-${end}/${SIZE}`, `${method} ${range}`);
      assert.equal(got.headers['accept-ranges'], 'bytes', `${method} ${range}`);
      assert.equal(got.headers['content-length'], String(end - start + 1), `${method} ${range}`);
      assertBytes(got.body, method === 'HEAD' ? Buffer.alloc(0) : MEDIA.subarray(start, end + 1));
    }
  }
});
