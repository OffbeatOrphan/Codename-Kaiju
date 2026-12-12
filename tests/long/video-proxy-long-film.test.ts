// A long test: a long film read at TV speed, with pauses longer than the upstream timeout, is never cut
// off. The full-scale twin of the first test in tests/unit/video-proxy-reconnects.test.ts: nothing scaled down
// here. The proxy's own numbers (the 30 s quiet timeout, the 128 MB buffer, the reconnect limit of 30) and a TV reading
// 1 MiB a second, in refills of 64 MiB
// with a pause after each, so it runs for the film's whole length: 2.5 hours, and the viewer pauses it 6 times, at random
// points, for a random 30 s to 5 min each. Each run's pauses come from a seed it prints;
// LONG_FILM_SEED=<seed> plays the same ones again.
// AltMount drops a link left quiet for 45 s (past the 30 s quiet timeout, short of the pause after a refill), and Codename:
// Kaiju finds the drop once it has sent what it holds ahead: about one reconnect per 250 MiB, some 36 in the film, and
// one more for most of the viewer's pauses, past the limit of 30. None may count, and the TV must get every byte, in
// order.
// Driven through the route as server.ts mounts it, against a fake AltMount on loopback that makes the film's bytes as it
// sends them (each 8-byte word its own offset), so memory stays small.
// A long test is never part of `npm run check`: it takes hours.
// Run: node --import tsx --test --test-force-exit tests/long/video-proxy-long-film.test.ts
// A shorter try: LONG_FILM_MINUTES=10 LONG_FILM_LIMIT=1 (minutes of film, the reconnect limit; about 10 minutes and the
// pauses, a few reconnects), which proves nothing on its own: a short film is not a long one.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { configData } from '../../src/config/index.ts';
import { createPlayStreamRoutes } from '../../src/routes/play.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';
import { captureLogs } from '../unit/capture-logs.ts';
import { assertBytes } from '../integration/parity/bytes.mjs';

const MIB = 1024 * 1024;
const MINUTES = Number(process.env.LONG_FILM_MINUTES ?? 150);
const LIMIT = Number(process.env.LONG_FILM_LIMIT ?? 30);
const RATE = 1 * MIB;             // the TV's film speed, bytes a second
const REFILL = 64 * MIB;          // what the TV reads at once before it pauses
const DROP_MS = 45_000;           // AltMount drops a link left quiet this long: past the proxy's own 30 s quiet timeout
const SIZE = MINUTES * 60 * RATE; // the film: its length at the TV's speed
const PAUSES = 6;                 // the viewer's pauses, each at a random point of the film
const PAUSE_S = [30, 300];        // each a random 30 s to 5 min
const SEED = Number(process.env.LONG_FILM_SEED ?? Math.floor(Math.random() * 2 ** 31));

/** A small seeded random number generator (mulberry32): the same seed gives the same pauses. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The viewer's pauses: where in the film (bytes), and how long (ms), in the film's order. */
function viewerPauses(seed: number): { at: number; ms: number }[] {
  const next = random(seed);
  return Array.from({ length: PAUSES }, () => ({
    at: Math.floor(next() * SIZE),
    ms: Math.round((PAUSE_S[0] + next() * (PAUSE_S[1] - PAUSE_S[0])) * 1000),
  })).sort((a, b) => a.at - b.at);
}

const saved = { url: configData.altmountUrl, key: configData.altmountApiKey, dev: configData.devDiagnostics, env: process.env.PLAY_STREAM_MAX_RECONNECTS };
after(() => {
  Object.assign(configData, { altmountUrl: saved.url, altmountApiKey: saved.key, devDiagnostics: saved.dev });
  if (saved.env === undefined) delete process.env.PLAY_STREAM_MAX_RECONNECTS; else process.env.PLAY_STREAM_MAX_RECONNECTS = saved.env;
});

/** The film's bytes from `offset`, `length` of them: each 8-byte word (from the film's start) holds its own offset. */
function filmBytes(offset: number, length: number): Buffer {
  const first = Math.floor(offset / 8) * 8;
  const words = Buffer.allocUnsafe(Math.ceil((offset + length - first) / 8) * 8);
  for (let p = 0; p < words.length; p += 8) words.writeBigUInt64LE(BigInt(first + p), p);
  return words.subarray(offset - first, offset - first + length);
}

/** A fake AltMount's stream route serving the film as a media server does (Range honoured), which hangs up a link left
 *  quiet (nothing read) for DROP_MS, as a link left idle a long time can be dropped. */
async function fakeAltmount() {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.headers.range ?? '');
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] !== '' ? Math.min(Number(m[2]), SIZE - 1) : SIZE - 1;
    const headers = { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 };
    res.writeHead(m ? 206 : 200, m ? { ...headers, 'Content-Range': `bytes ${start}-${end}/${SIZE}` } : headers);
    let at = start, lastRead = Date.now();
    const send = () => {
      while (at <= end) {
        const part = filmBytes(at, Math.min(256 * 1024, end + 1 - at));
        at += part.length;
        if (!res.write(part)) { res.once('drain', () => { lastRead = Date.now(); send(); }); return; }
      }
      res.end();
    };
    const idle = setInterval(() => { if (Date.now() - lastRead > DROP_MS) req.socket.destroy(); }, 1000);
    res.on('close', () => clearInterval(idle));
    send();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Codename: Kaiju's play routes, mounted as server.ts mounts them, with the proxy's own numbers. */
async function codenameKaiju() {
  const app = express();
  app.use('/play', createPlayStreamRoutes({ config: configData as any, handleStream: async () => {}, isStreamCached: () => false }));
  const server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** A TV playing the film at RATE: it reads REFILL bytes at once, then nothing until the film's time has caught up with
 *  what it read; at each of the viewer's pauses it reads nothing for that long, and the film's time stops with it.
 *  Checks every byte against the film as it comes, and says how far it got every 10 minutes (on stderr, which the log
 *  capture leaves alone, so a run's output shows it is alive). */
function watch(url: string, pauses: { at: number; ms: number }[]): Promise<{ got: number; complete: boolean }> {
  return new Promise((resolve, reject) => {
    let started = Date.now(); // the film's start, moved on by each of the viewer's pauses
    const ahead = [...pauses];
    const said = setInterval(() => process.stderr.write(`# ${Math.round((Date.now() - started) / 60_000)} min: the TV has ${Math.round(got / MIB)} of ${SIZE / MIB} MiB\n`), 600_000);
    let got = 0, sinceRefill = 0;
    http.get(`${url}/play/v?path=${encodeURIComponent('/movies/Long.Film.2024/Long.Film.2024.mkv')}`, res => {
      res.on('data', (chunk: Buffer) => {
        assertBytes(chunk, filmBytes(got, chunk.length), `the film's bytes at ${got}`);
        got += chunk.length;
        sinceRefill += chunk.length;
        if (ahead.length && got >= ahead[0].at) {
          const { ms } = ahead.shift()!;
          process.stderr.write(`# the viewer pauses for ${Math.round(ms / 1000)} s at ${Math.round(got / MIB)} MiB\n`);
          started += ms;
          res.pause();
          setTimeout(() => res.resume(), Math.max(0, (got / RATE) * 1000 - (Date.now() - started)));
        } else if (sinceRefill >= REFILL) {
          sinceRefill = 0;
          res.pause();
          setTimeout(() => res.resume(), Math.max(0, (got / RATE) * 1000 - (Date.now() - started)));
        }
      });
      const done = () => { clearInterval(said); resolve({ got, complete: res.complete && got === Number(res.headers['content-length']) }); };
      res.on('end', done);
      res.on('error', done);
    }).on('error', e => { clearInterval(said); reject(e); });
  });
}

const steps = (logs: string, name: string) =>
  logs.split('\n').map(l => parseStepLine(l)).filter((s): s is NonNullable<typeof s> => s?.step === name);

test(`a ${MINUTES}-minute film read at TV speed and paused ${PAUSES} times, over a link AltMount drops whenever it is left quiet, is never cut off`, { timeout: (MINUTES + PAUSES * PAUSE_S[1] / 60 + 30) * 60_000 }, async () => {
  const pauses = viewerPauses(SEED);
  process.stderr.write(`# seed ${SEED}: the viewer pauses ${pauses.map(p => `${Math.round(p.ms / 1000)} s at ${Math.round(p.at / MIB)} MiB`).join(', ')}\n`);
  const altmount = await fakeAltmount();
  Object.assign(configData, { altmountUrl: altmount.url, altmountApiKey: 'test-key', devDiagnostics: true });
  process.env.PLAY_STREAM_MAX_RECONNECTS = String(LIMIT);
  const kaiju = await codenameKaiju();
  try {
    let seen!: { got: number; complete: boolean };
    const logs = await captureLogs(async () => { seen = await watch(kaiju.url, pauses); });
    const reconnects = steps(logs, 'stream_reconnect');
    process.stderr.write(`# the TV got ${seen.got} of ${SIZE} bytes; AltMount was asked ${altmount.asked.length} times; ${reconnects.length} reconnects, ${reconnects.filter(r => r.counted !== false).length} counted\n`);
    assert.equal(seen.complete, true, `the stream ran to the film's end (got ${seen.got} of ${SIZE} bytes; ${steps(logs, 'stream_end').map(l => JSON.stringify(l))})`);
    assert.ok(altmount.asked.length > LIMIT + 1, `AltMount dropped the link more often than the limit of ${LIMIT} (asked ${altmount.asked.length} times)`);
    assert.ok(reconnects.every(r => r.counted === false && r.why === 'altmount_error'), 'no reconnect counted');
    const end = steps(logs, 'stream_end');
    assert.equal(end.length, 1, 'one stream_end line');
    assert.equal(end[0].why, 'done');
    assert.equal(end[0].bytes, SIZE, 'stream_end says the whole film was sent');
  } finally {
    kaiju.close();
    altmount.close();
  }
});
