// The log of a video's sending: the meter's sums on a clock of the test's own, and the lines the real doorway writes
// for a Reactor that goes quiet, a player that stops reading, and each way a stream ends.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/stream-meter.test.ts
import { after, before, test as nodeTest, type TestContext } from 'node:test';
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

const redirected = redirectConfigDir('ck-stream-meter-');
const { configData } = await import('../../src/config/index.ts');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { StreamMeter, LONGEST_KEPT, MAX_WAIT_LINES } = await import('../../src/play/streamMeter.ts');
const { parseStepLine } = await import('../../src/utils/stepTiming.ts');
const { bindDetailedLog, cleanLog } = await import('../../src/utils/appLog.ts');

const test = (name: string, fn: (t: TestContext) => Promise<void> | void) => nodeTest(name, { timeout: 8_000 }, fn);
type Line = NonNullable<ReturnType<typeof parseStepLine>>;
const linesOf = (logs: string): Line[] => logs.split('\n').map(parseStepLine).filter((l): l is Line => l !== null);

/** What a meter writes for `play`, which moves its clock. */
async function metered(facts: Record<string, unknown>, play: (m: InstanceType<typeof StreamMeter>, pass: (ms: number) => void) => void) {
  let now = 5000;
  const logs = await captureLogs(async () => {
    play(new StreamMeter({ stream: 7, video: 'file-7', firstByteMs: 12, clock: () => now, ...facts }), (ms) => { now += ms; });
  });
  return { lines: linesOf(logs), logs };
}

test('waits are timed to the millisecond, the short ones counted and only a long one given its own line', async () => {
  const { lines } = await metered({}, (m, pass) => {
    pass(0.4); m.sent(100, false);
    pass(3); m.sent(100, false);
    pass(42); m.sent(100, false);
    pass(137); m.sent(100, false);
    m.allSent(); m.end('done');
  });
  assert.deepEqual(lines.map(l => l.step), ['stream_wait', 'stream_end']);
  const [wait, end] = lines;
  assert.deepEqual([wait.ms, wait.ok, wait.into_ms, wait.stream], [137, true, 45, 7]);
  assert.equal(wait.bytes, 300);
  assert.deepEqual(end.waits, { from_1_ms: 3, from_10_ms: 2, from_100_ms: 1, from_1_s: 0 });
  assert.deepEqual(end.longest.map((w: { ms: number }) => w.ms), [137, 42, 3]);
  assert.match(end.longest[0].t, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual([end.why, end.ok, end.first_byte_ms, end.waited_ms, end.player_full_ms], ['done', true, 12, 182, 0]);
  assert.equal(end.bytes, 400);
});

test('time the player is full is the player\'s, never a wait', async () => {
  const { lines } = await metered({}, (m, pass) => {
    m.sent(100, true);
    pass(90_000); m.drained();
    pass(2); m.sent(100, true);
    m.allSent();
    pass(5000); m.drained();
    pass(3000); m.end('viewer_left');
  });
  assert.deepEqual(lines.map(l => l.step), ['stream_end']);
  assert.deepEqual([lines[0].player_full_ms, lines[0].waited_ms, lines[0].waits.from_1_ms], [95_000, 2, 1]);
});

test('the playing time in hand says whether a wait can have stopped the player', async () => {
  // 1000 bytes are 100 s of video.
  const { lines } = await metered({ size: 1000, lengthSec: 100 }, (m, pass) => {
    m.sent(300, false);                    // 30 s sent
    pass(10_000); m.sent(10, false);       // 10 s later: 20 s in hand at least
    pass(25_000); m.sent(10, false);       // 31 s sent, 35 s gone: it may have run dry
    m.end('viewer_left');
  });
  assert.deepEqual(lines.filter(l => l.step === 'stream_wait').map(l => l.in_hand_sec), [20, 0]);
  assert.deepEqual([lines[2].least_in_hand_sec, lines[2].sent_sec], [0, 32]);
});

test('a Reactor that is a little too slow all the time is told, though no wait is long', async () => {
  // Each piece is 40 ms of video and comes after 80 ms.
  const slow = await metered({ size: 1000, lengthSec: 40 }, (m, pass) => { for (let i = 0; i < 1000; i++) { pass(80); m.sent(1, false); } m.end('viewer_left'); });
  assert.deepEqual(slow.lines.map(l => [l.step, l.waits.from_100_ms, l.behind_ms]), [['stream_end', 0, 40_040]]);
  assert.match(slow.logs, /never waited 100 ms for the video \(longest wait 80 ms\)\. The video came up to 40 s later than it plays/);
  // A pause with the player full is no delay of the video's.
  const paused = await metered({ size: 1000, lengthSec: 1000 }, (m, pass) => { m.sent(10, true); pass(1_800_000); m.drained(); pass(5); m.sent(10, false); m.end('viewer_left'); });
  assert.deepEqual([paused.lines[0].behind_ms, paused.lines[0].waits.from_1_ms], [0, 1]);
});

test('with no length known nothing is said of playing time', async () => {
  const { lines } = await metered({ size: 1000 }, (m, pass) => { m.sent(300, false); pass(500); m.sent(1, false); m.end('done'); });
  for (const l of lines) for (const f of ['in_hand_sec', 'least_in_hand_sec', 'behind_ms', 'sent_sec']) assert.equal(f in l, false, `${l.step} ${f}`);
});

test('a bad evening fills neither the log nor the list of longest waits, and every wait is counted', async () => {
  const n = MAX_WAIT_LINES + 30;
  const { lines } = await metered({}, (m, pass) => {
    for (let i = 1; i <= n; i++) { pass(100 + i); m.sent(1, false); }
    m.end('viewer_left');
  });
  assert.equal(lines.filter(l => l.step === 'stream_wait').length, MAX_WAIT_LINES);
  const end = lines.at(-1)!;
  assert.equal(end.waits.from_100_ms, n);
  assert.deepEqual(end.longest.map((w: { ms: number }) => w.ms), Array.from({ length: LONGEST_KEPT }, (_, i) => 100 + n - i));
});

test('a stream that ends in the middle of a wait writes the wait too, and its end once', async () => {
  const { lines } = await metered({}, (m, pass) => { m.sent(1, false); pass(2500); m.end('reactor_error'); m.end('done'); });
  assert.deepEqual(lines.map(l => [l.step, l.ok, l.ms]), [['stream_wait', false, 2500], ['stream_end', false, 2500]]);
});

test('a long stream is also told in plain words', async () => {
  const quiet = await metered({}, (m, pass) => { m.sent(1, true); pass(61_000); m.end('viewer_left'); });
  assert.match(quiet.logs, /📼 Video stream 7 ran 61 s \(the player left\): it never waited 100 ms for the video/);
  const late = await metered({ size: 1000, lengthSec: 1000 }, (m, pass) => { m.sent(500, false); pass(61_000); m.sent(1, false); m.end('viewer_left'); });
  assert.match(late.logs, /it waited 1 time for the video, 61000 ms at the longest; by estimate the player still had 439 s of video at the least$/m);
});

/** Keeps the app's one thread at work, as a long calculation does. */
const work = (ms: number): void => { const until = performance.now() + ms; while (performance.now() < until); };

test('a long wait says what the Reactor was doing, and how much of it the app itself was at work', async () => {
  const logs = await captureLogs(async () => {
    let answered!: () => void;
    const asked = new Promise<void>(r => { answered = r; });
    const m = new StreamMeter({ stream: 1, video: 'v', firstByteMs: 0, reactorNow: async () => { setImmediate(answered); return { open: 9, busy: 4, missing: 2 }; } });
    m.sent(1, true);
    work(300); // while the player is full: no part of the wait after it
    m.drained();
    await asked;
    m.sent(1, false);
    work(200);
    m.sent(1, false);
    m.end('done');
  });
  const [idle, held] = linesOf(logs).filter(l => l.step === 'stream_wait');
  assert.deepEqual([idle.open, idle.busy, idle.missing], [9, 4, 2]);
  assert.ok(idle.app_busy_ms < 200, `the app was free: ${idle.app_busy_ms} of ${idle.ms} ms`);
  assert.ok(held.app_busy_ms >= 190, `the app was at work: ${held.app_busy_ms} of ${held.ms} ms`);
  assert.equal('open' in held, false, 'nobody could be asked meanwhile');
});

// --- Through the doorway ---

const PIECE = Buffer.alloc(64 * 1024, 7);
type Send = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let send: Send;
let askedLive: () => void = () => {};
let leftCame: () => void = () => {};
let reactor: http.Server, app: http.Server, baseUrl = '', dir = '';

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-meter-sock-'));
  reactor = http.createServer((req, res) => {
    if (req.url === '/v1/notices') { res.writeHead(200).flushHeaders(); return; }
    if (req.url === '/v1/live') {
      res.end(JSON.stringify({ plan: 100, open: 9, busy: 4, by_copy: {}, other: 4, copies: [{ id: 'file-1', missing: 2 }] }), () => askedLive());
      return;
    }
    if (req.url?.startsWith('/v1/prepared')) {
      res.end(JSON.stringify({ fileId: 'file-1', key: 'k', name: 'v.mkv', size: PIECE.length * 2, mime: 'video/x-matroska', durationSec: 4000, archiveKind: 'plain', libraryHit: true }));
      return;
    }
    send(req, res);
  });
  const socketPath = path.join(dir, 'control.sock');
  await new Promise<void>(r => reactor.listen(socketPath, r));
  process.env.BACKEND_ID = 'kaiju';
  setKaijuBackendForTests(createKaijuBackend({ socketPath }));
  const web = express();
  // A player that is gone before its request reaches the video's route.
  web.use((req, res, next) => { if (!req.headers['x-left']) { next(); return; } res.once('close', () => { next(); leftCame(); }); req.socket.destroy(); });
  web.use('/:manifestKey/play', createPlayStreamRoutes({ config: configData as any, handleStream: async () => {} }));
  // A small buffer: every piece fills the connection, and more goes on only when it has drained.
  app = http.createServer({ highWaterMark: 1 }, web);
  await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}/biome/play/v?path=file-1`;
});

after(async () => {
  for (const s of [app, reactor]) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  setKaijuBackendForTests(null);
  delete process.env.BACKEND_ID;
  fs.rmSync(dir, { recursive: true, force: true });
  redirected.restore();
});

/** The lines written while `play` runs and until `ends` streams have ended. */
async function heard(play: () => Promise<unknown>, ends = 1): Promise<{ lines: Line[]; logs: string }> {
  const saved: string[] = [];
  const logs = await captureLogs(async () => {
    const record = console.log;
    let done = 0, all!: () => void;
    const ended = new Promise<void>(r => { all = r; });
    console.log = (...a: unknown[]) => { record(...a); saved.push(String(a[0])); if (String(a[0]).includes('"stream_end"') && ++done === ends) all(); };
    await play();
    await ended;
  });
  return { lines: linesOf(logs), logs };
}
const head = (res: http.ServerResponse, length: number) => res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': String(length) });

test('a Reactor that goes quiet in the middle leaves a wait line, with what it was doing, and the bytes are whole', async () => {
  const { getActiveBackend } = await import('../../src/backends/index.ts');
  await getActiveBackend().findPrepared({ nzbUrl: 'http://indexer.example/a.nzb', title: 'A.Film.2026', indexerName: 'Idx' } as any);
  send = (_req, res) => {
    head(res, PIECE.length * 2);
    res.write(PIECE);
    // The rest comes only once the app has asked what the Reactor is doing: that is, in a long wait.
    askedLive = () => setImmediate(() => res.end(PIECE));
  };
  let body!: Buffer;
  const { lines, logs } = await heard(async () => { body = Buffer.from(await (await fetch(baseUrl)).arrayBuffer()); });
  assertBytes(body, Buffer.concat([PIECE, PIECE]));
  const end = lines.at(-1)!;
  const wait = lines.find(l => l.step === 'stream_wait' && l.bytes === PIECE.length)!;
  assert.ok(wait.ms >= 100, `${wait.ms} ms`);
  assert.ok(wait.in_hand_sec > 1900, `half of 4000 s was sent: ${wait.in_hand_sec}`);
  assert.deepEqual([end.why, end.sent_sec, end.stream], ['done', 4000, wait.stream]);
  assert.equal(end.bytes, PIECE.length * 2);
  assert.ok(end.waits.from_100_ms >= 1);
  bindDetailedLog(() => false);
  try {
    const shared = linesOf(cleanLog(logs));
    assert.equal(cleanLog(logs).includes('file-1'), false);
    assert.deepEqual(shared.at(-1)!.longest, end.longest);
  } finally { bindDetailedLog(() => true); }
});

test('a player that stops reading leaves no wait line: the time is the player\'s', async () => {
  const pieces = 1600; // 100 MB: more than any connection's own buffers hold
  let full!: () => void;
  const held = new Promise<void>(r => { full = r; });
  send = (_req, res) => {
    head(res, PIECE.length * pieces);
    let left = pieces;
    const more = (): void => {
      while (left > 0) {
        left--;
        if (res.write(PIECE)) continue;
        // Nothing moves for a second: every buffer up to the player is full.
        const stuck = setTimeout(() => full(), 1000);
        res.once('drain', () => { clearTimeout(stuck); more(); });
        return;
      }
      res.end();
    };
    more();
  };
  let got = 0;
  const { lines } = await heard(() => new Promise<void>((resolve, reject) => {
    http.get(baseUrl, { agent: false }, (res) => {
      res.pause();
      void held.then(() => { res.on('data', (c: Buffer) => { got += c.length; }); res.on('end', resolve); res.resume(); });
    }).on('error', reject);
  }));
  assert.equal(got, PIECE.length * pieces);
  // A busy computer may make a short wait of its own; the second the player read nothing is never one.
  const end = lines.at(-1)!;
  assert.ok(end.player_full_ms >= 900, `${end.player_full_ms} ms`);
  assert.ok((end.longest[0]?.ms ?? 0) < 900, `${end.longest[0]?.ms} ms`);
  assert.equal(end.why, 'done');
});

test('a part asked for counts its playing time by the whole video, and the wait for its first bytes is told', async () => {
  const { getActiveBackend } = await import('../../src/backends/index.ts');
  await getActiveBackend().findPrepared({ nzbUrl: 'http://indexer.example/a.nzb', title: 'A.Film.2026', indexerName: 'Idx' } as any);
  send = (_req, res) => {
    setTimeout(() => {
      res.writeHead(206, { 'Content-Length': String(PIECE.length), 'Content-Range': `bytes ${PIECE.length}-${PIECE.length * 2 - 1}/${PIECE.length * 2}` });
      res.end(PIECE);
    }, 50);
  };
  const { lines } = await heard(async () => { await (await fetch(baseUrl, { headers: { Range: `bytes=${PIECE.length}-` } })).arrayBuffer(); });
  const end = lines.at(-1)!;
  assert.equal(end.sent_sec, 2000, 'half of 4000 s');
  assert.ok(end.first_byte_ms >= 45, `${end.first_byte_ms} ms`);
});

test('a player gone before its request is reached is sent nothing and leaves nothing open', async () => {
  const { videoBeingSent } = await import('../../src/play/playingFile.ts');
  let asked = 0;
  send = (_req, res) => { asked++; head(res, 1); res.end('x'); };
  const reached = new Promise<void>(r => { leftCame = r; });
  const logs = await captureLogs(async () => {
    http.get(baseUrl, { agent: false, headers: { 'x-left': '1' } }).on('error', () => {});
    await reached;
    await (await fetch(baseUrl)).arrayBuffer(); // one that stayed: whatever the first began has begun by now
    while (videoBeingSent() && asked < 2) await new Promise(r => setImmediate(r));
  });
  assert.equal(asked, 1);
  assert.equal(videoBeingSent(), false);
  assert.equal(linesOf(logs).filter(l => l.step === 'stream_end').length, 1);
});

test('a Reactor that does not answer is not asked again meanwhile', async () => {
  let asks = 0, first!: () => void, second!: () => void;
  const once = new Promise<void>(r => { first = r; }), late = new Promise<void>(r => { second = r; });
  const m = new StreamMeter({ stream: 1, video: 'v', firstByteMs: 0, reactorNow: () => { asks++; first(); return new Promise(() => {}); } });
  await captureLogs(async () => {
    await once;
    m.sent(1, false);
    setTimeout(second, 250);
    await late;
    m.end('done');
  });
  assert.equal(asks, 1);
});

test('each way a stream ends has its own word', async () => {
  const half: Send = (_req, res) => { head(res, PIECE.length * 2); res.write(PIECE); };
  const opened = (headers = {}) => new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get(baseUrl, { agent: false, headers }, (res) => { res.on('error', () => {}); res.once('data', () => resolve(res)); }).on('error', reject);
  });
  send = half;
  const left = await heard(async () => { (await opened()).destroy(); });
  assert.deepEqual(left.lines.filter(l => l.step === 'stream_end').map(l => [l.why, l.ok]), [['viewer_left', true]]);

  let broken!: http.ServerResponse;
  send = (req, res) => { half(req, res); broken = res; };
  const broke = await heard(async () => { await opened(); broken.destroy(); });
  assert.deepEqual(broke.lines.filter(l => l.step === 'stream_end').map(l => [l.why, l.ok]), [['reactor_error', false]]);

  // A part asked for ends the whole-file stream before it.
  send = half;
  const replaced = await heard(async () => { await opened(); (await opened({ Range: 'bytes=0-' })).destroy(); }, 2);
  assert.deepEqual(replaced.lines.filter(l => l.step === 'stream_end').map(l => l.why), ['replaced', 'viewer_left']);

  send = (_req, res) => { head(res, PIECE.length * 2); res.end(); };
  const none = await captureLogs(async () => { await fetch(baseUrl, { method: 'HEAD' }); });
  assert.deepEqual(linesOf(none), [], 'a HEAD sends no video');
});
