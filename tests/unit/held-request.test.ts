// A film that breaks while it plays, because the line or the provider is away for a moment: the player's
// request on /play/v is held open and goes on with the same file at the same byte. No error, no other copy, while it
// can still come back; past the longest hold the player goes to Regeneration as ever. A video asked for the first time
// is never held. Through the routes as server.ts mounts them, against a stand-in Reactor on a real Unix socket.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/held-request.test.ts
import { after, afterEach, before, beforeEach, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { until } from './stand-in-reactor.ts';
import { assertBytes } from '../integration/parity/bytes.mjs';

const redirected = redirectConfigDir('ck-held-');

const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { mountPlayerLinks } = await import('../../src/addon/stremioRoutes.ts');
const { decodeTileEnvelope, encodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');
const { videoBeingSent } = await import('../../src/play/playingFile.ts');
const { isVideoPathBroken } = await import('../../src/play/streamCache.ts');
const { recall, remember } = await import('../../src/play/sourceMemory.ts');
const { holdTimes } = await import('../../src/play/heldRequest.ts');

const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
const usual = { ...holdTimes };

const SIZE = 64;
const MEDIA = Buffer.from(Array.from({ length: SIZE }, (_, i) => i));

type Says = 'video' | 'away' | 'busy' | 'gone' | 'silent' | 'other-size' | 'other-end' | 'other-file' | 'whole' | 'past-end' | 'no-bytes';
interface Asked { file: string; range?: string; noRange: boolean; biome: string | null; closed: boolean; cut: () => void }

/** A stand-in Reactor (distributor/CONTRACT.md). `says`: how it answers from now on. `breakAfter`: the bytes it sends of
 *  a video before it waits for the test, which breaks the stream off with `cut()`. */
async function startReactor() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-held-sock-'));
  const socketPath = path.join(dir, 'control.sock');
  const asked: Asked[] = [];
  const how: { says: Says; saysOf: Map<string, Says>; breakAfter?: number } = { says: 'video', saysOf: new Map() };
  const refuse = (res: http.ServerResponse, status: number, reason: string, isBadSource = false) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `refused: ${reason}`, isBadSource, sourceOnly: false, episodeOnly: false, reason }));
  };
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/notices') { res.writeHead(200).flushHeaders(); return; }
    const url = new URL(req.url ?? '/', 'http://x');
    if (!url.pathname.startsWith('/v1/stream/')) { refuse(res, 404, 'not_found'); return; }
    const file = url.pathname.split('/').pop() ?? '';
    const noRange = url.searchParams.get('_norange') === '1';
    const one: Asked = { file, range: req.headers.range, noRange, biome: url.searchParams.get('biome'), closed: false, cut: () => res.destroy() };
    asked.push(one);
    res.once('close', () => { one.closed = true; });
    const says = how.saysOf.get(file) ?? how.says;
    if (says === 'silent') return;
    if (says === 'away') { refuse(res, 503, 'provider_unavailable'); return; }
    if (says === 'busy') { refuse(res, 503, 'busy'); return; }
    if (says === 'past-end') { refuse(res, 416, 'bad_range'); return; }
    if (says === 'gone') { refuse(res, 404, 'missing_articles', true); return; }
    const m = noRange || says === 'whole' ? null : /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0, end = (m?.[2] ? Number(m[2]) : SIZE - 1) - (says === 'other-end' ? 5 : 0);
    const body = MEDIA.subarray(start, end + 1);
    res.writeHead(m ? 206 : 200, {
      'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': String(body.length),
      ETag: says === 'other-file' ? '"another"' : `"${file}"`,
      ...(m ? { 'Content-Range': `bytes ${start}-${end}/${says === 'other-size' ? SIZE + 1 : SIZE}` } : {}),
    });
    if (says === 'no-bytes') { res.flushHeaders(); setImmediate(() => res.destroy()); return; }
    if (how.breakAfter !== undefined && how.breakAfter < body.length) res.write(body.subarray(0, how.breakAfter));
    else res.end(body);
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
const savedConsole = { log: console.log, warn: console.warn };

before(async () => {
  const app = express();
  // A player whose connection takes nothing more: what is sent to it stays with the app.
  app.use((req, _res, next) => { if (req.headers['x-takes-nothing']) Object.assign(req.socket, { _write: () => {}, _writev: () => {} }); next(); });
  mountPlayerLinks(app, {
    meta: { manifest: { id: 'a', name: 'A' }, resolveBaseUrl: () => base, getContext: () => undefined, profileNameOf: () => undefined },
    addon: { manifest: () => ({ id: 'a' }), streams: async () => ({ streams: [] }) },
    playRoutes: createPlayStreamRoutes({ handleStream: async () => {} }),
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

let nth = 0;
/** A film of its own for each test: what a viewer was sent is remembered between them. */
let film = '';
beforeEach(async () => {
  film = `film-${++nth}`;
  process.env.BACKEND_ID = 'kaiju';
  reactor = await startReactor();
  setKaijuBackendForTests(createKaijuBackend({ socketPath: reactor.socketPath }));
  Object.assign(holdTimes, usual, { firstTryMs: 5, nextTryMs: 10 });
  console.log = console.warn = () => {};
});
afterEach(async () => {
  Object.assign(console, savedConsole);
  await reactor.close();
  await until(() => !videoBeingSent(), 'every stream is over, and the computer may sleep');
});

interface Player { status: number; headers: http.IncomingHttpHeaders; body: Buffer; state: 'open' | 'whole' | 'cut'; leave: () => void; /** It is gone, and says no more. */ reset: () => void }

/** A player's request, on a connection of its own, that brings a way to Regeneration as Delivery's address does. */
function ask(file: string, range?: string, biome = 'biome-a', more: Record<string, string> = {}): Player {
  const fb = encodeURIComponent(`/${biome}/play/stream/film.mkv?t=${encodeTileEnvelope({ ref: 'r', rc: 0, ci: 0 })}`);
  const player: Player = { status: 0, headers: {}, body: Buffer.alloc(0), state: 'open', leave: () => { req.destroy(); }, reset: () => { req.socket?.resetAndDestroy(); } };
  const cut = () => { if (player.state === 'open') player.state = 'cut'; };
  const req = http.request(`${base}/${biome}/play/v?path=${file}&_fb=${fb}`, { agent: false, headers: { ...more, ...(range ? { Range: range } : {}) } }, res => {
    player.status = res.statusCode ?? 0;
    player.headers = res.headers;
    res.on('data', (c: Buffer) => { player.body = Buffer.concat([player.body, c]); });
    res.on('end', () => { if (res.complete) player.state = 'whole'; });
    res.on('error', cut);
    res.on('close', cut);
  });
  req.on('error', cut).end();
  return player;
}
async function answered(file: string, range?: string, biome?: string): Promise<Player> {
  const player = ask(file, range, biome);
  await until(() => player.state !== 'open', `an answer for ${file} ${range ?? 'whole'}`);
  return player;
}
/** The film plays: the viewer was sent its first bytes. */
const plays = async (biome?: string) => { assert.equal((await answered(film, 'bytes=0-9', biome)).status, 206); };
const triesOf = (file: string) => reactor.asked.filter(a => a.file === file).length;
const nextStop = (player: Player) => new URL(player.headers.location!).searchParams;

test('the longest hold leaves a player well within its 60 s', async () => {
  assert.ok(usual.longestMs >= 40_000, 'a drop of 30 s and the way back fit in it');
  assert.ok(usual.longestMs <= 50_000, 'after a jump in an MKV 50 s went well, 70 s did not');
});

test('the provider is away as a playing film asks for its next part: the request is held, then answered from exactly that byte', async () => {
  const source = { nzbUrl: `http://indexer.example/${film}.nzb`, title: 'Held.Film.2026' };
  remember({ source, ready: { nzoId: '1', videoPath: film, videoSize: SIZE } });
  await plays();
  reactor.how.says = 'away';
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 4, 'the Reactor is asked again and again');
  assert.equal(held.status, 0, 'the player has heard nothing: no error, no redirect');
  reactor.how.says = 'video';
  await until(() => held.state === 'whole', 'the held request is answered');
  assert.equal(held.status, 206);
  assert.equal(held.headers['content-range'], `bytes 20-${SIZE - 1}/${SIZE}`);
  assertBytes(held.body, MEDIA.subarray(20));
  assert.ok(reactor.asked.slice(1).every(a => a.range === 'bytes=20-' && a.biome === 'biome-a'), 'the same part, for the same viewer');
  assert.equal(isVideoPathBroken(film), false, 'the video is not at fault');
  assert.ok(recall(source).ready, 'and is still remembered ready');
});

for (const [asks, range, from, last] of [['the whole file', undefined, 0, 63], ['a part to the end', 'bytes=10-', 10, 63], ['a part with an end', 'bytes=10-40', 10, 40]] as const) {
  test(`the stream itself breaks off (${asks}): the same answer goes on at the next byte, none twice and none left out`, async () => {
    reactor.how.breakAfter = 7;
    const player = ask(film, range);
    await until(() => player.body.length === 7, 'the first bytes');
    reactor.how.says = 'away';
    reactor.asked[0].cut();
    await until(() => triesOf(film) >= 3, 'the Reactor is asked again');
    assert.equal(player.state, 'open');
    reactor.how.says = 'video';
    reactor.how.breakAfter = undefined;
    await until(() => player.state !== 'open', 'the answer ends');
    assert.equal(player.state, 'whole');
    assertBytes(player.body, MEDIA.subarray(from, last + 1));
    assert.equal(reactor.asked.at(-1)!.range, `bytes=${from + 7}-${last}`);
    assert.equal(reactor.asked.at(-1)!.noRange, false);
  });
}

test('a film that stood still for longer than the longest hold, as in a pause, is held in full when it breaks off then', async () => {
  holdTimes.longestMs = 150;
  reactor.how.breakAfter = 7;
  const player = ask(film, 'bytes=10-');
  await until(() => player.body.length === 7, 'the first bytes');
  await new Promise(r => setTimeout(r, 200)); // sleep-ok: the pause itself, longer than the longest hold
  reactor.how.says = 'away';
  reactor.asked[0].cut();
  await until(() => triesOf(film) >= 3 || player.state !== 'open', 'it is held');
  reactor.how.says = 'video';
  reactor.how.breakAfter = undefined;
  await until(() => player.state !== 'open', 'the answer ends');
  assertBytes(player.body, MEDIA.subarray(10));
});

for (const says of ['other-size', 'other-end', 'other-file', 'whole', 'past-end'] as const) {
  test(`an answer never goes on in the middle with anything but the same file up to the same end (${says})`, async () => {
    reactor.how.breakAfter = 7;
    const player = ask(film, 'bytes=10-40');
    await until(() => player.body.length === 7, 'the first bytes');
    reactor.how.says = says;
    reactor.how.breakAfter = undefined;
    reactor.asked[0].cut();
    await until(() => player.state !== 'open', 'the answer ends');
    assert.equal(player.state, 'cut', 'it breaks off, as it always did');
    assertBytes(player.body, MEDIA.subarray(10, 17));
  });
}

for (const [says, range] of [['whole', 'bytes=20-'], ['past-end', 'bytes=20-'], ['whole', 'bytes=-20']] as const) {
  test(`a held request for a part (${range}) takes only that part: anything else (${says}) is an error, not bytes from the start and not another copy`, async () => {
    await plays();
    reactor.how.says = 'away';
    const held = ask(film, range);
    await until(() => triesOf(film) >= 3, 'the hold began');
    reactor.how.says = says;
    await until(() => held.state !== 'open', 'an answer');
    assert.equal(held.status, 502);
    assert.equal(isVideoPathBroken(film), false);
  });
}

test('a held request for the last bytes of the file is answered with those', async () => {
  await plays();
  reactor.how.says = 'away';
  const held = ask(film, 'bytes=60-63');
  await until(() => triesOf(film) >= 3, 'the hold began');
  reactor.how.says = 'video';
  await until(() => held.state !== 'open', 'an answer');
  assert.equal(held.status, 206);
  assertBytes(held.body, MEDIA.subarray(60));
});

test('a player that leaves while the last bytes still drain to it frees everything', async () => {
  const player = ask(film, 'bytes=20-', 'biome-a', { 'X-Takes-Nothing': '1' });
  await until(() => reactor.asked[0]?.closed, 'the Reactor has sent all and closed');
  for (let n = 0; n < 200; n++) await new Promise(r => setImmediate(r)); // the app has seen that close too
  assert.equal(videoBeingSent(), true, 'the player has not taken the bytes yet');
  player.reset();
  await until(() => !videoBeingSent(), 'the stream is over');
});

test('away past the longest hold: the player goes to Regeneration as ever, and its next request is not held again', async () => {
  holdTimes.longestMs = 60;
  await plays();
  reactor.how.says = 'away';
  const held = await answered(film, 'bytes=20-');
  assert.ok(triesOf(film) > 2, 'it was held first');
  assert.equal(held.status, 302);
  assert.equal(nextStop(held).get('_norange'), '1');
  assert.deepEqual(decodeTileEnvelope(nextStop(held).get('t')!), { ref: 'r', rc: 1, ci: 1 });
  assert.equal(isVideoPathBroken(film), true);
  const before = triesOf(film);
  assert.equal((await answered(film, 'bytes=20-')).status, 302);
  assert.equal(triesOf(film), before + 1, 'given up: asked once');
});

test('a Reactor that stays silent once the hold began does not keep the player past the longest hold', async () => {
  holdTimes.longestMs = 100;
  await plays();
  reactor.how.says = 'away';
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 3, 'the hold began');
  reactor.how.says = 'silent';
  await until(() => held.state !== 'open', 'an answer');
  assert.equal(held.status, 302);
});

test('a film whose part is truly gone is not held', async () => {
  await plays();
  reactor.how.says = 'gone';
  assert.equal((await answered(film, 'bytes=20-')).status, 302);
  assert.equal(triesOf(film), 2);
});

test('a video asked for the first time is not held: another copy helps, as ever; nor is it for another viewer of the film', async () => {
  reactor.how.says = 'away';
  assert.equal((await answered(film, 'bytes=0-')).status, 302);
  assert.equal(triesOf(film), 1);
  reactor.how.says = 'video';
  await plays('biome-a');
  reactor.how.says = 'away';
  assert.equal((await answered(film, 'bytes=0-', 'biome-b')).status, 302);
  assert.equal(triesOf(film), 3);
});

test('busy is waited out when the film was playing; a video asked for the first time hears it at once, as ever', async () => {
  reactor.how.says = 'busy';
  assert.equal((await answered(film, 'bytes=0-')).status, 503);
  assert.equal(triesOf(film), 1);
  reactor.how.says = 'video';
  await plays();
  reactor.how.says = 'busy';
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 5 || held.state !== 'open', 'it is asked again');
  assert.equal(held.status, 0, 'the player has heard no error');
  reactor.how.says = 'video';
  await until(() => held.state !== 'open', 'answered');
  assert.equal(held.status, 206);
  assertBytes(held.body, MEDIA.subarray(20));
});

test('one viewer\'s held requests never end another viewer\'s stream of the same film', async () => {
  await plays('biome-a');
  reactor.how.breakAfter = 7;
  const other = ask(film, 'bytes=0-', 'biome-b');
  await until(() => other.body.length === 7, 'the other viewer watches');
  reactor.how.breakAfter = undefined;
  reactor.how.says = 'away';
  const held: Player[] = [];
  for (let n = 0; n < 8; n++) {
    const range = `bytes=${20 + n}-`;
    held.push(ask(film, range));
    await until(() => reactor.asked.filter(a => a.range === range).length >= 2, `part ${n} is held`);
  }
  assert.equal(other.state, 'open', 'the other viewer still watches');
  assert.equal(reactor.asked.find(a => a.biome === 'biome-b')!.closed, false);
  await until(() => held.filter(p => p.state === 'cut').length === 3, 'the first viewer\'s own oldest ones ended: six streams of a film, as ever');
  reactor.how.says = 'video';
  await until(() => held.every(p => p.state !== 'open'), 'the rest are answered');
  assert.deepEqual(held.map(p => p.state), [...Array(3).fill('cut'), ...Array(5).fill('whole')]);
  assert.equal(other.state, 'open');
  other.leave();
});

test('a viewer who opens one stream too many ends their own oldest, not another viewer\'s, held or older', async () => {
  reactor.how.breakAfter = 7;
  const watch = async (from: number, biome: string) => {
    const player = ask(film, `bytes=${from}-`, biome);
    await until(() => player.body.length === 7, `${biome} watches from ${from}`);
    return player;
  };
  const older = await watch(0, 'biome-b');
  const own: Player[] = [];
  for (let n = 1; n <= 4; n++) own.push(await watch(n, 'biome-a'));
  const held = await watch(5, 'biome-b');
  holdTimes.nextTryMs = 20_000; // it stays held
  reactor.how.says = 'away';
  reactor.asked.at(-1)!.cut();
  await until(() => triesOf(film) === 7, 'the other viewer\'s newest is held');
  reactor.how.says = 'video';
  own.push(await watch(6, 'biome-a'));
  await until(() => [older, held, ...own].some(p => p.state === 'cut'), 'one of the seven ends');
  assert.deepEqual([older, held].map(p => p.state), ['open', 'open']);
  assert.deepEqual(own.map(p => p.state), ['cut', 'open', 'open', 'open', 'open']);
  for (const p of [older, held, ...own]) p.leave();
});

test('a request that is given up does not forget the film while another stream of its viewer is open', async () => {
  reactor.how.breakAfter = 7;
  const watching = ask(film, 'bytes=0-');
  await until(() => watching.body.length === 7, 'the film plays');
  holdTimes.longestMs = 60;
  reactor.how.says = 'away';
  assert.equal((await answered(film, 'bytes=20-')).status, 302, 'the other request is given up');
  holdTimes.longestMs = usual.longestMs;
  reactor.asked[0].cut();
  const then = triesOf(film);
  await until(() => triesOf(film) >= then + 2 || watching.state !== 'open', 'the film that plays is held');
  reactor.how.says = 'video';
  reactor.how.breakAfter = undefined;
  await until(() => watching.state !== 'open', 'it goes on');
  assertBytes(watching.body, MEDIA);
});

test('an answer that begins and brings no byte does not start the longest hold anew', async () => {
  holdTimes.longestMs = 150;
  await plays();
  reactor.how.says = 'away';
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 3, 'the hold began');
  reactor.how.says = 'no-bytes';
  await until(() => held.state !== 'open', 'it is given up');
  assert.equal(held.body.length, 0);
});

test('the start of a film asked for again some time after its last byte is a new showing, not held; a later part still is', async () => {
  holdTimes.newShowingMs = 0;
  await plays();
  reactor.how.says = 'away';
  assert.equal((await answered(film, 'bytes=0-')).status, 302);
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 5 || held.state !== 'open', 'it is held');
  assert.equal(held.state, 'open');
  held.leave();
});

test('still busy at the end of the longest hold: 503, and no other copy', async () => {
  holdTimes.longestMs = 100;
  await plays();
  reactor.how.says = 'away';
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 3, 'the hold began');
  reactor.how.says = 'busy';
  await until(() => held.state !== 'open', 'an answer');
  assert.equal(held.status, 503);
  assert.equal(isVideoPathBroken(film), false);
});

test('busy, and the last try cut off by the end of the longest hold: still 503, and no other copy', async () => {
  holdTimes.longestMs = 300;
  await plays();
  reactor.how.says = 'busy';
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 3, 'the hold began');
  reactor.how.says = 'silent';
  await until(() => held.state !== 'open', 'an answer');
  assert.equal(held.status, 503);
  assert.equal(isVideoPathBroken(film), false);
});

test('a player that leaves ends its hold: the Reactor is asked no more', async () => {
  await plays();
  reactor.how.says = 'away';
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 3, 'the hold began');
  held.leave();
  await until(() => !videoBeingSent(), 'the hold ends');
  const then = triesOf(film);
  await new Promise(r => setTimeout(r, 60)); // sleep-ok: six tries' time in which nothing may be asked
  assert.equal(triesOf(film), then);
  assert.equal(isVideoPathBroken(film), false, 'the video is not at fault');
});

test('a player that asks again for the same part takes over from its held request; another part is held beside it', async () => {
  await plays();
  reactor.how.says = 'away';
  const first = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 2, 'the first is held');
  const other = ask(film, 'bytes=50-');
  await until(() => reactor.asked.some(a => a.range === 'bytes=50-'), 'the other part is held too');
  const again = ask(film, 'bytes=20-');
  await until(() => first.state === 'cut', 'the first is let go');
  assert.equal(other.state, 'open');
  reactor.how.says = 'video';
  await until(() => again.state === 'whole' && other.state === 'whole', 'both are answered');
  assertBytes(again.body, MEDIA.subarray(20));
  assertBytes(other.body, MEDIA.subarray(50));
});

test('another film plays at once while one is held', async () => {
  await plays();
  reactor.how.saysOf.set(film, 'away');
  const held = ask(film, 'bytes=20-');
  await until(() => triesOf(film) >= 3, 'the hold began');
  const other = await answered(`${film}-other`, 'bytes=0-');
  assert.equal(other.status, 206);
  assertBytes(other.body, MEDIA);
  assert.equal(held.state, 'open');
  held.leave();
});
