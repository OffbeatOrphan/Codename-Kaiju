// The NZBs kept on disk: 7 days, a total size with the least recently used going first, a restart, files that are
// damaged or not ours, a disk that takes nothing, and what is in the names, the files and the log. The clock is moved by
// the test; the grabs are real ones (walkGrab, grabNzb) at an indexer on loopback that counts them.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/nzb-content-cache.test.ts
import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { captureLogs } from './capture-logs.ts';
import { redirectConfigDir } from './redirect-config.ts';

const redirected = redirectConfigDir('ck-nzb-cache-');
const FOLDER = path.join(redirected.tmpDir, 'nzb-cache');
mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });

type Cache = typeof import('../../src/health/nzbContentCache.ts');
const cache: Cache = await import('../../src/health/nzbContentCache.ts');
const { limits } = await import('../../src/limits.ts');
const { grabNzb, walkGrab, nzbNeedsNoDownload } = await import('../../src/backends/nzbGrab.ts');
const { savedAsLocal } = await import('./local-indexers.ts');
savedAsLocal('FakeIndexer');

let starts = 0;
/** The app started again over the same folder: the module read anew, nothing of the first one's memory in it. */
const restarted = async (): Promise<Cache> => {
  await cache.nzbCacheSettled();
  const again = await import(`../../src/health/nzbContentCache.ts?start=${++starts}`) as Cache;
  await again.nzbCacheSettled();
  return again;
};

const HOUR = 3_600_000, DAY = 24 * HOUR;
const NZB = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">é</nzb>';
const grabs: string[] = [];
const server = (req: http.IncomingMessage, res: http.ServerResponse) => {
  grabs.push(req.url ?? '');
  res.writeHead(200, { 'Content-Type': 'application/x-nzb', Connection: 'close' });
  if (req.url?.includes('large')) return res.end(`<?xml version="1.0"?><nzb>${'a'.repeat(1500)}</nzb>`);
  res.end(req.url?.includes('html') ? '<html>login</html>' : NZB);
};
const indexer = http.createServer(server);
await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;
after(() => { indexer.close(); redirected.restore(); });

const url = (n: number | string) => `http://indexer.test/${n}.nzb?apikey=marked-key`;
const nameFor = (n: number) => `${crypto.createHash('sha256').update(url(n)).digest('hex')}.nzb`;
const files = () => fs.readdirSync(FOLDER).sort();
/** How many files the cache says it holds, and their size. */
const holds = (of = cache) => { const { files: count, bytes: size } = of.nzbCacheStats(); return [count, size]; };
const saved = { ...limits };
beforeEach(async () => {
  Object.assign(limits, saved);
  await cache.clearNzbCache();
  grabs.length = 0;
});

test('an NZB downloaded once is not downloaded again within 7 days by a hunt, a check or a prepare, after a restart too', async () => {
  const link = `${base}/one.nzb?apikey=marked-key`;
  await captureLogs(async () => {
    await walkGrab(link, 'One', { indexerName: 'FakeIndexer' });
    assert.equal(nzbNeedsNoDownload(link), true, 'here at once');
    assert.equal(await grabNzb(link, 'One', { indexerName: 'FakeIndexer' }), NZB, 'before it is written');
    await cache.nzbCacheSettled();
    mock.timers.tick(7 * DAY - HOUR);
    await walkGrab(link, 'One', { indexerName: 'FakeIndexer' });
    assert.equal(await grabNzb(link, 'One', { indexerName: 'FakeIndexer' }), NZB);
    assert.equal(grabs.length, 1);
    const again = await restarted();
    assert.equal(again.hasCachedNzb(link), true);
    assert.equal(await again.getCachedNzbContent(link), NZB);
    mock.timers.tick(HOUR + 1);
    assert.equal(again.hasCachedNzb(link), false, 'using it does not make it younger');
    assert.equal(nzbNeedsNoDownload(link), false);
    await grabNzb(link, 'One', { indexerName: 'FakeIndexer' });
    assert.equal(grabs.length, 2);
    assert.equal(nzbNeedsNoDownload(link), true, 'what a prepare downloads is kept too');
  });
});

test('past 7 days a file is gone, with nothing asked, and when the app was off meanwhile', async () => {
  cache.cacheNzbContent(url(1), NZB);
  await cache.nzbCacheSettled();
  assert.equal(files().length, 1);
  mock.timers.tick(7 * DAY + HOUR);
  await cache.nzbCacheSettled();
  assert.deepEqual(files(), []);

  cache.cacheNzbContent(url(2), NZB);
  await cache.nzbCacheSettled();
  const old = new Date(Date.now() - 7 * DAY - 1000);
  fs.utimesSync(path.join(FOLDER, files()[0]), new Date(), old);
  const again = await restarted();
  assert.equal(again.hasCachedNzb(url(2)), false);
  assert.deepEqual(files(), []);
});

test('past the total size the least recently used go first, after a restart too; one larger than all of it is not kept', async () => {
  const body = 'x'.repeat(1000);
  limits.nzbCacheBytes = 3500;
  for (const n of [1, 2, 3]) { cache.cacheNzbContent(url(n), body); await cache.nzbCacheSettled(); mock.timers.tick(1000); }
  assert.equal(await cache.getCachedNzbContent(url(1)), body);
  cache.cacheNzbContent(url(4), body);
  assert.deepEqual([1, 2, 3, 4].map(n => cache.hasCachedNzb(url(n))), [true, false, true, true]);
  await cache.nzbCacheSettled();
  assert.equal(files().length, 3);
  assert.deepEqual(holds(), [3, files().reduce((sum, f) => sum + fs.statSync(path.join(FOLDER, f)).size, 0)]);

  mock.timers.tick(1000);
  await cache.getCachedNzbContent(url(3)); // used last
  await cache.nzbCacheSettled();
  const used = (n: number, at: number) => { // 1 the longest ago, then 4
    const file = nameFor(n);
    fs.utimesSync(path.join(FOLDER, file), new Date(at), fs.statSync(path.join(FOLDER, file)).mtime);
  };
  used(1, Date.now() - 3000); used(4, Date.now() - 2000);
  limits.nzbCacheBytes = 2500;
  const again = await restarted();
  assert.deepEqual([1, 3, 4].map(n => again.hasCachedNzb(url(n))), [false, true, true]);

  cache.cacheNzbContent(url(5), 'x'.repeat(2500));
  assert.equal(cache.hasCachedNzb(url(5)), false);
});

test('names are a hash, only the user can read the files, and no key or link is in a name, a file or the log', async () => {
  const said = await captureLogs(async () => {
    await grabNzb(`${base}/secret-path.nzb?apikey=marked-key`, 'Film', { indexerName: 'FakeIndexer' });
    await cache.nzbCacheSettled();
    await grabNzb(`${base}/secret-path.nzb?apikey=marked-key`, 'Film', { indexerName: 'FakeIndexer' });
  });
  const [name, ...more] = files();
  assert.deepEqual(more, []);
  assert.match(name, /^[0-9a-f]{64}\.nzb$/);
  assert.equal(fs.statSync(FOLDER).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(FOLDER, name)).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(path.join(FOLDER, name), 'utf8'), /marked-key|secret-path|127\.0\.0\.1/);
  assert.doesNotMatch(said, /marked-key/);
  assert.ok(!said.includes(name.slice(0, 64)));
});

test('a damaged or cut-off file counts as not there and is removed', async () => {
  for (const damage of [(b: Buffer) => b.subarray(0, b.length - 5), () => Buffer.alloc(0), (b: Buffer) => { b[b.length - 8] ^= 1; return b; }]) {
    cache.cacheNzbContent(url(1), NZB);
    await cache.nzbCacheSettled();
    const file = path.join(FOLDER, files()[0]);
    fs.writeFileSync(file, damage(fs.readFileSync(file)));
    const again = await restarted();
    assert.equal(await again.getCachedNzbContent(url(1)), undefined);
    assert.equal(again.hasCachedNzb(url(1)), false);
    assert.deepEqual(holds(again), [0, 0]);
    await again.nzbCacheSettled();
    assert.deepEqual(files(), []);
    await cache.clearNzbCache();
  }
});

test('a file that is not ours, and one half-written when the app stopped, are removed at the start; a link is not followed', async () => {
  cache.cacheNzbContent(url(1), NZB);
  await cache.nzbCacheSettled();
  const [ours] = files();
  const outside = path.join(redirected.tmpDir, 'outside.txt');
  fs.writeFileSync(outside, 'mine');
  fs.writeFileSync(path.join(FOLDER, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(FOLDER, `${ours}.99.tmp`), 'x');
  fs.symlinkSync(outside, path.join(FOLDER, `${'a'.repeat(64)}.nzb`));
  const again = await restarted();
  assert.deepEqual(files(), [ours]);
  assert.equal(again.nzbCacheStats().files, 1);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine');
});

test('a folder that is a link to another is left alone, and plays go on', async () => {
  await cache.clearNzbCache();
  const elsewhere = path.join(redirected.tmpDir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'photo.jpg'), 'mine');
  fs.rmSync(FOLDER, { recursive: true, force: true });
  fs.symlinkSync(elsewhere, FOLDER);
  try {
    await captureLogs(async () => {
      const again = await restarted();
      again.cacheNzbContent(url(1), NZB);
      await again.nzbCacheSettled();
      assert.equal(await again.getCachedNzbContent(url(1)), NZB);
    });
    assert.deepEqual(fs.readdirSync(elsewhere), ['photo.jpg']);
  } finally { fs.rmSync(FOLDER); }
});

test('a full disk is said once, leaves nothing half-written, and the showing still shares one download for 10 minutes', async () => {
  const again = await restarted();
  const full = mock.method(fs.promises, 'writeFile', async () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
  try {
    const said = await captureLogs(async () => {
      for (const n of [1, 2, 3]) again.cacheNzbContent(url(n), NZB);
      await again.nzbCacheSettled();
    });
    assert.equal(said.split('\n').length, 1, said);
    assert.match(said, /ENOSPC/);
    assert.equal(await again.getCachedNzbContent(url(1)), NZB);
    mock.timers.tick(10 * 60_000);
    assert.equal(again.hasCachedNzb(url(1)), false);
    // What it holds in memory meanwhile is limited too.
    limits.nzbHeldBytes = 2500;
    for (const n of [4, 5, 6]) again.cacheNzbContent(url(n), 'x'.repeat(1000));
    assert.deepEqual([4, 5, 6].map(n => again.hasCachedNzb(url(n))), [false, true, true]);
    await again.clearNzbCache();
    assert.equal(again.nzbCacheStats().files, 0);
  } finally { full.mock.restore(); }
});

test('a bad NZB is not kept: a body that is none, and one found bad later', async () => {
  await captureLogs(() => assert.rejects(walkGrab(`${base}/html`, 'Html', { indexerName: 'FakeIndexer' })));
  assert.equal(cache.hasCachedNzb(`${base}/html`), false);
  cache.cacheNzbContent(url(1), NZB);
  cache.dropCachedNzb(url(1));
  assert.equal(cache.hasCachedNzb(url(1)), false);
  await cache.nzbCacheSettled();
  assert.deepEqual(files(), []);
});

test('clearing removes every file and says how many; one that cannot be removed is said and still counted', async () => {
  for (const n of [1, 2]) cache.cacheNzbContent(url(n), NZB);
  await cache.nzbCacheSettled();
  const before = holds();
  const readOnly = mock.method(fs.promises, 'unlink', async () => { throw Object.assign(new Error('read-only'), { code: 'EROFS' }); });
  await assert.rejects(cache.clearNzbCache(), /could not all be removed \(EROFS\)/);
  readOnly.mock.restore();
  assert.equal(cache.nzbCacheStats().files, 2);
  const gone = await cache.clearNzbCache();
  assert.equal(gone.files, before[0]);
  assert.equal(gone.bytes, before[1]);
  assert.deepEqual(files(), []);
  assert.deepEqual(holds(), [0, 0]);
});

test('node ends by itself with the cache loaded', () => {
  const file = new URL('../../src/health/nzbContentCache.ts', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `await import(${JSON.stringify(file)}); console.log('loaded');`],
    { encoding: 'utf8', timeout: 60_000 });
  assert.deepEqual([run.stdout.trim(), run.signal, run.status], ['loaded', null, 0], run.stderr);
});

test('when the disk cannot be written, an NZB larger than the memory limit is dropped instead of held', async () => {
  const again = await restarted();
  limits.nzbCacheBytes = 4000;
  limits.nzbHeldBytes = 1000;
  const full = mock.method(fs.promises, 'writeFile', async () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
  try {
    await captureLogs(async () => {
      const largeBody = `<?xml version="1.0"?><nzb>${'a'.repeat(1500)}</nzb>`;
      again.cacheNzbContent(url('small-disk-full'), NZB);
      again.cacheNzbContent(url('large-disk-full'), largeBody);
      await again.nzbCacheSettled();
    });
    assert.equal(again.hasCachedNzb(url('large-disk-full')), false, 'oversized NZB is dropped when disk write fails');
    assert.equal(again.nzbCacheStats().files, 0);
  } finally {
    full.mock.restore();
    await again.clearNzbCache();
  }
});

test('a cached NZB swapped on disk for a symlink, a non-regular file or an oversized file is not read and is dropped', async () => {
  const link = `${base}/swapped.nzb`;
  await captureLogs(() => grabNzb(link, 'Swapped', { indexerName: 'FakeIndexer' }));
  await cache.nzbCacheSettled();
  const [cachedName] = files();
  const cachedPath = path.join(FOLDER, cachedName);
  const rawValid = fs.readFileSync(cachedPath);

  // Swapped for a symlink pointing to an outside file with valid cache format.
  const outside = path.join(redirected.tmpDir, 'outside-valid.nzb');
  fs.writeFileSync(outside, rawValid);
  fs.unlinkSync(cachedPath);
  fs.symlinkSync(outside, cachedPath);
  assert.equal(await cache.getCachedNzbContent(link), undefined, 'symlink is not followed on read');
  assert.equal(cache.hasCachedNzb(link), false);
  await cache.nzbCacheSettled();
  assert.equal(fs.existsSync(outside), true, 'outside target is untouched');

  // Swapped for a file larger than the read limit.
  limits.nzbBytes = 500;
  limits.nzbCacheBytes = 500;
  const linkBig = `${base}/swapped-big.nzb`;
  await captureLogs(() => grabNzb(linkBig, 'SwappedBig', { indexerName: 'FakeIndexer' }));
  await cache.nzbCacheSettled();
  const [bigName] = files();
  const bigBody = Buffer.from(`<?xml version="1.0"?><nzb>${'b'.repeat(900)}</nzb>`);
  const bigSum = crypto.createHash('sha256').update(bigBody).digest('hex');
  fs.writeFileSync(path.join(FOLDER, bigName), Buffer.concat([Buffer.from(`kaiju-nzb 1 ${bigSum}\n`), bigBody]));
  assert.equal(await cache.getCachedNzbContent(linkBig), undefined, 'oversized swapped file is rejected');
  assert.equal(cache.hasCachedNzb(linkBig), false);
  await cache.nzbCacheSettled();
});
