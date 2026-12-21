// The video proxy's reconnects: the /v route between the viewer's player and AltMount. A TV reading at film
// speed fills its buffer, then reads nothing for a while, so the proxy's upstream request goes quiet and is given up
// after its timeout; each such give-up is a reconnect. A reconnect counts toward the limit only when no film came
// through since the one before it, so a long film is never cut off, while an AltMount that sends nothing any more
// still ends the stream as before.
//
// Scaled down so a film plays in seconds: the 30 s quiet timeout is 60 ms here and the 128 MB buffer 128 KiB (the route's
// test seam, `videoProxy`), and the reconnect limit of 30 is 3 (its tuning number, with the dev switch on). Driven
// through the route as server.ts mounts it, against a fake AltMount on loopback.
// Run: node --import tsx --test tests/unit/video-proxy-reconnects.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { configData } from '../../src/config/index.ts';
import { createPlayStreamRoutes } from '../../src/routes/play.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';
import { captureLogs } from './capture-logs.ts';
import { assertBytes } from '../integration/parity/bytes.mjs';

const QUIET_MS = 60;
const LIMIT = 3;
const saved = { url: configData.altmountUrl, key: configData.altmountApiKey, dev: configData.devDiagnostics, env: process.env.PLAY_STREAM_MAX_RECONNECTS };
after(() => {
  Object.assign(configData, { altmountUrl: saved.url, altmountApiKey: saved.key, devDiagnostics: saved.dev });
  if (saved.env === undefined) delete process.env.PLAY_STREAM_MAX_RECONNECTS; else process.env.PLAY_STREAM_MAX_RECONNECTS = saved.env;
});

/** Point the AltMount Backend at the fake, with the reconnect limit at LIMIT. */
function useAltmount(url: string): void {
  Object.assign(configData, { altmountUrl: url, altmountApiKey: 'test-key', devDiagnostics: true });
  process.env.PLAY_STREAM_MAX_RECONNECTS = String(LIMIT);
}

/** A film's bytes: each position's own value, so a byte out of place shows. */
function film(size: number): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4) b.writeUInt32LE(i >>> 0, i);
  return b;
}

type Answer = 'film' | 'drops-when-idle' | 'half' | 'silent' | 'hang-up';

/** A fake AltMount's stream route: answers each request in turn as `answer(n)` says (n from 1): `film` serves the
 *  bytes asked for, as a media server does; `drops-when-idle` serves them too, but hangs up once its link has been left
 *  quiet (nothing read) for twice the quiet timeout, as a link left idle a long time can be dropped; `half` sends half of them and hangs up; `silent` sends the headers and then
 *  nothing, holding the connection open; `hang-up` sends the headers and hangs up 20 ms later. */
async function fakeAltmount(media: Buffer, answer: (n: number) => Answer = () => 'film') {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.headers.range ?? '');
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] !== '' ? Math.min(Number(m[2]), media.length - 1) : media.length - 1;
    const headers = { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 };
    res.writeHead(m ? 206 : 200, m ? { ...headers, 'Content-Range': `bytes ${start}-${end}/${media.length}` } : headers);
    const how = answer(asked.length);
    if (how === 'silent' || how === 'hang-up') {
      res.flushHeaders();
      if (how === 'hang-up') setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    if (how === 'drops-when-idle') {
      let at = start, lastRead = Date.now();
      const send = () => {
        while (at <= end) {
          const part = media.subarray(at, Math.min(at + 64 * 1024, end + 1));
          at += part.length;
          if (!res.write(part)) { res.once('drain', () => { lastRead = Date.now(); send(); }); return; }
        }
        res.end();
      };
      const idle = setInterval(() => { if (Date.now() - lastRead > 2 * QUIET_MS) req.socket.destroy(); }, 10);
      res.on('close', () => clearInterval(idle));
      send();
      return;
    }
    if (how === 'half') {
      res.write(media.subarray(start, start + Math.ceil((end - start + 1) / 2)), () => setTimeout(() => req.socket.destroy(), 20));
      return;
    }
    res.end(media.subarray(start, end + 1));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Codename: Kaiju's play routes, mounted as server.ts mounts them, with the proxy scaled down. */
async function codenameKaiju() {
  const app = express();
  app.use('/play', createPlayStreamRoutes({
    config: configData as any, handleStream: async () => {}, isStreamCached: () => false,
    videoProxy: { upstreamQuietMs: QUIET_MS, bufferBytes: 128 * 1024 },
  }));
  const server = http.createServer(app);
  server.keepAliveTimeout = 100; // a cut-off stream's connection closes soon after, not after Node's 5 s
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** A TV playing the video: it reads `refill` bytes at once, then nothing for `pauseMs`, until the stream ends or is cut
 *  off. Resolves with every byte it got and whether the stream ended complete. */
function watch(url: string, refill: number, pauseMs: number): Promise<{ body: Buffer; complete: boolean }> {
  return new Promise((resolve, reject) => {
    http.get(`${url}/play/v?path=${encodeURIComponent('/movies/Long.Film.2024/Long.Film.2024.mkv')}`, res => {
      const parts: Buffer[] = [];
      let got = 0, sinceRefill = 0;
      res.on('data', (chunk: Buffer) => {
        parts.push(chunk);
        got += chunk.length;
        sinceRefill += chunk.length;
        if (sinceRefill >= refill) {
          sinceRefill = 0;
          res.pause();
          setTimeout(() => res.resume(), pauseMs);
        }
      });
      const done = () => resolve({ body: Buffer.concat(parts), complete: res.complete && got === Number(res.headers['content-length']) });
      res.on('end', done);
      res.on('error', done);
    }).on('error', reject);
  });
}

const steps = (logs: string, name: string) =>
  logs.split('\n').map(l => parseStepLine(l)).filter((s): s is NonNullable<typeof s> => s?.step === name);

test('a long film read at TV speed, over a link AltMount drops whenever it is left quiet, is never cut off', async () => {
  // A long film on a TV can pause its reading over a hundred times, far past the limit of 30: here 20
  // pauses against a limit of 3, each long enough for AltMount to drop the idle link. Film comes through between
  // every two drops, so none of the reconnects counts.
  const media = film(96 * 1024 * 1024); // more than the loopback's socket buffers hold, so each pause reaches AltMount
  const altmount = await fakeAltmount(media, () => 'drops-when-idle');
  useAltmount(altmount.url);
  const kaiju = await codenameKaiju();
  try {
    let seen!: { body: Buffer; complete: boolean };
    const logs = await captureLogs(async () => { seen = await watch(kaiju.url, media.length / 20, QUIET_MS * 3); });
    assert.equal(seen.complete, true, `the stream ran to the film's end (got ${seen.body.length} bytes; ${steps(logs, 'stream_end').map(l => JSON.stringify(l))})`);
    assert.ok(altmount.asked.length > LIMIT + 2, `AltMount dropped the link more often than the limit (asked ${altmount.asked.length} times)`);
    assert.ok(steps(logs, 'stream_reconnect').every(r => r.counted === false && r.why === 'altmount_error'), 'no reconnect counted');
    assertBytes(seen.body, media, 'the TV got the whole film, in order');
    const end = steps(logs, 'stream_end');
    assert.equal(end.length, 1, 'one stream_end line');
    assert.equal(end[0].why, 'done');
  } finally {
    kaiju.close();
    altmount.close();
  }
});

for (const [how, why] of [['silent', 'quiet'], ['hang-up', 'altmount_error']] as const) {
  test(`an AltMount that sends no more film still ends the stream once the limit is used up (${how}: ${why})`, async () => {
    // Half the film comes, then every later request brings nothing: the first reconnect is free (film came through
    // before it), the next LIMIT count, and the one after them is not made.
    const media = film(512 * 1024);
    const altmount = await fakeAltmount(media, n => (n === 1 ? 'half' : how));
    useAltmount(altmount.url);
    const kaiju = await codenameKaiju();
    try {
      let seen!: { body: Buffer; complete: boolean };
      const logs = await captureLogs(async () => { seen = await watch(kaiju.url, media.length, 0); });
      assert.equal(seen.complete, false, 'the stream is cut off');
      assertBytes(seen.body, media.subarray(0, media.length / 2), 'the TV got the half AltMount sent');
      assert.equal(altmount.asked.length, LIMIT + 2, 'the first request, a free reconnect and LIMIT counted ones');
      const reconnects = steps(logs, 'stream_reconnect');
      assert.deepEqual(reconnects.map(r => [r.why, r.counted, r.used, r.limit]), [
        ['altmount_error', false, 0, LIMIT],
        [why, true, 1, LIMIT],
        [why, true, 2, LIMIT],
        [why, true, 3, LIMIT],
      ]);
      const half = media.length / 2;
      assert.ok(reconnects.every(r => r.bytes === half), 'each reconnect line says the half was sent');
      assert.ok(reconnects.every(r => r.video === 'Long.Film.2024.mkv' && r.ran_ms >= 0 && r.ok === true));
      const end = steps(logs, 'stream_end');
      assert.equal(end.length, 1, 'one stream_end line');
      assert.deepEqual([end[0].why, end[0].ok, end[0].used, end[0].limit, end[0].reconnects],
        [why, false, LIMIT, LIMIT, LIMIT + 1]);
      assert.equal(end[0].bytes, half, 'stream_end says the half was sent');
    } finally {
      kaiju.close();
      altmount.close();
    }
  });
}

test('a viewer who leaves ends the stream with stream_end "viewer_left", not as a failure', async () => {
  const media = film(32 * 1024 * 1024);
  const altmount = await fakeAltmount(media);
  useAltmount(altmount.url);
  const kaiju = await codenameKaiju();
  try {
    const logs = await captureLogs(async () => {
      await new Promise<void>((resolve, reject) => {
        http.get(`${kaiju.url}/play/v?path=${encodeURIComponent('/movies/Long.Film.2024/Long.Film.2024.mkv')}`, res => {
          res.once('data', () => { res.destroy(); resolve(); });
        }).on('error', reject);
      });
      await new Promise(r => setTimeout(r, 300)); // the proxy hears the close at once
    });
    const end = steps(logs, 'stream_end');
    assert.equal(end.length, 1, 'one stream_end line');
    assert.deepEqual([end[0].why, end[0].ok, end[0].used, end[0].reconnects], ['viewer_left', true, 0, 0]);
    assert.ok(end[0].bytes > 0 && end[0].bytes < media.length, `bytes sent before the viewer left (${end[0].bytes})`);
  } finally {
    kaiju.close();
    altmount.close();
  }
});

test('a viewer pausing far longer than the upstream timeout, over a healthy AltMount, causes no reconnect at all', async () => {
  // The quiet clock runs only while the viewer waits for film: a pause stops it, and the next read starts it again.
  const media = film(32 * 1024 * 1024);
  const altmount = await fakeAltmount(media);
  useAltmount(altmount.url);
  const kaiju = await codenameKaiju();
  try {
    let seen!: { body: Buffer; complete: boolean };
    // A few refills, each followed by a pause of 25 quiet timeouts.
    const logs = await captureLogs(async () => { seen = await watch(kaiju.url, media.length / 4, QUIET_MS * 25); });
    assert.equal(seen.complete, true, 'the stream ran to the film\'s end');
    assertBytes(seen.body, media, 'the TV got the whole film, in order');
    assert.deepEqual(steps(logs, 'stream_reconnect'), [], 'no reconnect');
    assert.equal(altmount.asked.length, 1, 'AltMount was asked once');
    const end = steps(logs, 'stream_end');
    assert.deepEqual([end[0]?.why, end[0]?.reconnects], ['done', 0]);
  } finally {
    kaiju.close();
    altmount.close();
  }
});

test('a file path that climbs out of its folder is refused and never reaches AltMount', async () => {
  const altmount = await fakeAltmount(film(1024 * 1024));
  useAltmount(altmount.url);
  const kaiju = await codenameKaiju();
  try {
    for (const bad of ['../../etc/passwd', '/movies/../../x.mkv', 'movies\\..\\x.mkv']) {
      const status = await new Promise<number>((resolve, reject) => {
        http.get(`${kaiju.url}/play/v?path=${encodeURIComponent(bad)}`, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); }).on('error', reject);
      });
      assert.equal(status, 400, bad);
    }
    assert.equal(altmount.asked.length, 0, 'AltMount was asked for nothing');
  } finally {
    kaiju.close();
    altmount.close();
  }
});
