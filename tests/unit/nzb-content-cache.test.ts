// The NZBs kept in memory for reuse: each leaves by itself once it is past its 10 minutes, though nothing
// is asked or added, at most 50 are kept, and the timer that drops them neither piles up nor keeps node alive. The
// clock is faked; the grabs are real ones (walkGrab, grabNzb) at an indexer on loopback that counts them.
// Run: npm run test:unit
import { test, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { cacheNzbContent, getCachedNzbContent } from '../../src/health/nzbContentCache.ts';
import { limits } from '../../src/limits.ts';
import { grabNzb, walkGrab } from '../../src/backends/nzbGrab.ts';
import { captureLogs } from './capture-logs.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('FakeIndexer'); // the stand-in indexers here are on loopback: indexers added at a local address

const TEN_MINUTES = 600_000;
const NZB = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>';

const grabs: string[] = []; // each NZB asked of the indexer
const indexer = http.createServer((req, res) => {
  grabs.push(req.url ?? '');
  const pad = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('pad') ?? 0);
  res.writeHead(200, { 'Content-Type': 'application/x-nzb', Connection: 'close' });
  res.end(pad > 0 ? `<?xml version="1.0"?><nzb><!--${'x'.repeat(pad)}--></nzb>` : NZB);
});
await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;
after(() => indexer.close());

const START = Date.parse('2026-12-20T12:00:00Z');
let wallOffset = 0; // NTP-like wall-clock shift: moves Date.now() without moving monotonic performance.now()
let freezeAt: number | undefined; // holds both clocks at START while inMemory() peeks without evicting
let realDateNow!: () => number;
/** Time goes by in lockstep: each timer fires at its own virtual time, not at the end of the jump. */
const pass = (ms: number) => { mock.timers.tick(ms); };
/** Whether the NZB is still in memory. Asking drops one that is too old, so it peeks as at `START`, when none is. */
const inMemory = (url: string): boolean => {
  freezeAt = START;
  try { return getCachedNzbContent(url) !== undefined; } finally { freezeAt = undefined; }
};
const urls = (n: number) => Array.from({ length: n }, (_, i) => `http://indexer.test/${i}.nzb`);

let timers = 0; // every timer set
let waits: number[] = []; // every delay passed to setTimeout
let lastTimerFn: (() => void) | undefined;
beforeEach(() => {
  wallOffset = 0;
  freezeAt = undefined;
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  realDateNow = Date.now;
  mock.method(performance, 'now', () => freezeAt ?? realDateNow());
  mock.method(Date, 'now', () => freezeAt ?? (realDateNow() + wallOffset));
  const faked = globalThis.setTimeout;
  timers = 0;
  waits = [];
  lastTimerFn = undefined;
  mock.method(globalThis, 'setTimeout', ((fn: (...a: any[]) => void, delay?: number, ...rest: any[]) => {
    timers++;
    waits.push(delay ?? 0);
    lastTimerFn = () => fn(...rest);
    return faked(fn, delay, ...rest);
  }) as typeof setTimeout);
});
afterEach(() => {
  wallOffset = 0;
  freezeAt = undefined;
  pass(2 * TEN_MINUTES); // nothing is left for the next test
  mock.restoreAll();
  mock.timers.reset();
});

test('an NZB stays in memory up to its 10 minutes and then leaves by itself, with nothing asked or added', () => {
  const [url] = urls(1);
  cacheNzbContent(url, NZB);
  pass(TEN_MINUTES - 1);
  assert.equal(inMemory(url), true, 'just before');
  pass(1);
  assert.equal(inMemory(url), true, 'at 10 minutes');
  pass(1);
  assert.equal(inMemory(url), false, 'just after');
});

test('re-storing the oldest URL moves it to the tail so newer entries behind it still leave on time', () => {
  const [a, b] = urls(2);
  cacheNzbContent(a, NZB);
  pass(100_000);
  cacheNzbContent(b, NZB);
  pass(100_000);
  cacheNzbContent(a, NZB); // moves a behind b
  // Initial timer from a@0 fires at 600_001 with 0 evictions and must re-arm for b@100_000 (700_001), not a@200_000.
  pass(400_001);
  assert.deepEqual([a, b].map(inMemory), [true, true], 'neither expired at 600_001');
  pass(99_999);
  assert.deepEqual([a, b].map(inMemory), [true, true], 'b still kept at its 10 minutes');
  pass(1);
  assert.deepEqual([a, b].map(inMemory), [true, false], 'b left at 700_001 while refreshed a stayed');
  pass(99_999);
  assert.deepEqual([a, b].map(inMemory), [true, false], 'a still kept at its refreshed 10 minutes');
  pass(1);
  assert.deepEqual([a, b].map(inMemory), [false, false], 'a left at 800_001');
});

test('49 and 50 NZBs are all kept; the 51st pushes out the oldest alone, and the timer re-arms cleanly', () => {
  const all = urls(51);
  const kept = () => all.filter(inMemory).length;
  for (const url of all.slice(0, 49)) { cacheNzbContent(url, NZB); pass(1); }
  assert.equal(kept(), 49);
  cacheNzbContent(all[49], NZB);
  assert.equal(kept(), 50);
  pass(1);
  cacheNzbContent(all[50], NZB);
  assert.equal(kept(), 50);
  assert.equal(inMemory(all[0]), false, 'the oldest');
  // Initial timer for evicted all[0] fires at 600_001 with 0 evictions and re-arms for all[1] (600_002).
  pass(TEN_MINUTES - 49);
  assert.equal(kept(), 50, 'all[1] is at exact 10 minutes at 600_001');
  assert.equal(timers, 2, 'timer re-armed after 0-eviction wake');
  pass(1);
  assert.equal(inMemory(all[1]), false, 'all[1] left at 600_002');
  assert.equal(kept(), 49);
  pass(49);
  assert.equal(kept(), 0);
});

test('re-storing the oldest URL while 50 are kept pushes none out and moves it behind the rest', () => {
  const all = urls(51);
  for (const url of all.slice(0, 50)) { cacheNzbContent(url, NZB); pass(1); }
  cacheNzbContent(all[0], NZB);
  assert.equal(all.slice(0, 50).filter(inMemory).length, 50, 'none evicted on re-store');
  cacheNzbContent(all[50], NZB);
  assert.equal(inMemory(all[0]), true, 're-stored oldest moved to tail and stayed');
  assert.equal(inMemory(all[1]), false, 'next-oldest was evicted instead');
  assert.equal(all.filter(inMemory).length, 50);
});

test('wall-clock jumps (backward or forward) do not break eviction order or prematurely expire NZBs', () => {
  const [a, b] = urls(2);
  cacheNzbContent(a, NZB);
  pass(1_000);
  wallOffset = -5 * 60_000; // NTP steps wall clock backward 5 minutes
  cacheNzbContent(b, NZB);
  pass(TEN_MINUTES - 1_000);
  assert.deepEqual([a, b].map(inMemory), [true, true], 'a at 10m, b at 9m59s');
  pass(1);
  assert.deepEqual([a, b].map(inMemory), [false, true], 'a left at 10m+1ms despite backward wall jump');
  pass(1_000);
  assert.deepEqual([a, b].map(inMemory), [false, false], 'b left at 10m+1ms despite backward wall jump');

  const [c] = urls(1);
  cacheNzbContent(c, NZB);
  pass(1_000);
  wallOffset = 15 * 60_000; // NTP steps wall clock forward 15 minutes
  assert.equal(getCachedNzbContent(c), NZB, 'c is still reused despite forward wall jump');
  pass(TEN_MINUTES - 1_000);
  assert.equal(getCachedNzbContent(c), NZB, 'c still valid at 10m monotonic');
  pass(1);
  assert.equal(inMemory(c), false, 'c left at 10m+1ms monotonic');
});

test('timer delay is never negative even when the clock advances between expiry check and re-arm', () => {
  const [url] = urls(1);
  cacheNzbContent(url, NZB);
  pass(TEN_MINUTES); // exact TTL_MS boundary: entry is not expired yet
  // Simulate an early timer wake where the clock advances 2 ms between isExpired and watchExpiry.
  let reads = 0;
  const skewed = () => (reads++ === 0 ? realDateNow() : realDateNow() + 2);
  mock.method(Date, 'now', skewed);
  mock.method(performance, 'now', skewed);
  lastTimerFn!();
  assert.ok(waits.every(w => w >= 1), `expected all setTimeout delays >= 1, got ${JSON.stringify(waits)}`);
  mock.method(Date, 'now', () => freezeAt ?? (realDateNow() + wallOffset));
  mock.method(performance, 'now', () => freezeAt ?? realDateNow());
  pass(1);
  assert.equal(inMemory(url), false, 're-armed timer evicts on next ms');
});

test('one timer serves them all, and none is set once the last NZB has left', () => {
  for (const url of urls(200)) cacheNzbContent(url, NZB);
  assert.equal(timers, 1);
  pass(TEN_MINUTES + 1);
  assert.equal(timers, 1, 'not set again for nothing');
  cacheNzbContent(urls(1)[0], NZB);
  assert.equal(timers, 2, 'set again for the next NZB');
});

test('a grab reuses the NZB through its 10 minutes and asks the indexer again only after', async () => {
  const url = `${base}/reuse.nzb`;
  const grab = () => grabNzb(url, 'Grab Test', undefined, '', 'FakeIndexer');
  await captureLogs(async () => {
    await walkGrab(url, 'Grab Test', '', 'FakeIndexer');
    pass(TEN_MINUTES);
    assert.equal(await grab(), NZB);
    assert.equal(grabs.length, 1, 'reused at 10 minutes');
    pass(1);
    assert.equal(inMemory(url), false, 'gone before anyone asks');
    assert.equal(await grab(), NZB);
    assert.equal(grabs.length, 2, 'asked again after');
  });
});

test('total cached NZB bytes stay within limits.nzbCacheBytes, evicting oldest entries and skipping oversized ones', async () => {
  const prevCap = limits.nzbCacheBytes;
  limits.nzbCacheBytes = 1000;
  try {
    const [a, b, c, huge] = urls(4);
    const body400 = 'a'.repeat(400);
    const body500 = 'b'.repeat(500);
    cacheNzbContent(a, body400);
    cacheNzbContent(b, body400);
    assert.deepEqual([inMemory(a), inMemory(b)], [true, true], '800 bytes fit within 1000');
    // Storing 500 bytes pushes total to 1300 > 1000, so oldest (a) is evicted leaving b + c = 900.
    cacheNzbContent(c, body500);
    assert.deepEqual([inMemory(a), inMemory(b), inMemory(c)], [false, true, true], 'oldest evicted for byte cap');
    // Re-storing b with the same size does not double-count or evict c.
    cacheNzbContent(b, body400);
    assert.deepEqual([inMemory(b), inMemory(c)], [true, true], 're-storing accounts for replaced bytes');
    // An entry larger than the entire cache budget is not cached and keeps existing entries.
    cacheNzbContent(huge, 'x'.repeat(1001));
    assert.deepEqual([inMemory(b), inMemory(c), inMemory(huge)], [true, true, false]);

    // Through real walkGrab + grabNzb callers: a second large NZB evicts the first when over the byte budget.
    grabs.length = 0;
    const first = `${base}/first.nzb?pad=600`;
    const second = `${base}/second.nzb?pad=600`;
    await captureLogs(async () => {
      await walkGrab(first, 'First', '', 'FakeIndexer');
      await walkGrab(second, 'Second', '', 'FakeIndexer');
      assert.equal(grabs.length, 2);
      // second is still cached; first was evicted by byte budget and must be fetched again.
      await grabNzb(second, 'Second', undefined, '', 'FakeIndexer');
      assert.equal(grabs.length, 2, 'second reused from cache');
      await grabNzb(first, 'First', undefined, '', 'FakeIndexer');
      assert.equal(grabs.length, 3, 'first evicted by byte cap and fetched again');
    });
  } finally {
    limits.nzbCacheBytes = prevCap;
  }
});

test('node ends by itself with an NZB still in memory', () => {
  const cache = new URL('../../src/health/nzbContentCache.ts', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    `const { cacheNzbContent } = await import(${JSON.stringify(cache)}); cacheNzbContent('http://indexer.test/a.nzb', '<nzb></nzb>'); console.log('stored');`],
  { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.stdout.trim(), 'stored', run.stderr);
  assert.equal(run.signal, null, 'stopped by the time limit: the timer kept node alive');
  assert.equal(run.status, 0, run.stderr);
});
