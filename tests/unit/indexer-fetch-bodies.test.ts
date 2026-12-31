// What an indexer's answer may look like on the way and still be read (an empty body marked as packed, deflate with and
// without its wrapper), and that an answer nobody reads is let go of: an NZB grab that is refused stops reading at once
// and gives its connection back.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-fetch-bodies.test.ts
import './own-config.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { limits, BodyTooLargeError } from '../../src/limits.ts';
import { fetchFromIndexer } from '../../src/indexerFetch.ts';
import { grabNzb } from '../../src/backends/nzbGrab.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { captureLogs } from './capture-logs.ts';
import { noneRests, savedAsLocal } from './local-indexers.ts';

const NZB = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file subject="x"><segments><segment bytes="1" number="1">a@b</segment></segments></file></nzb>';
const RSS = '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title><item><title>Synthetic.Film.2026.1080p.WEB-DL.H264-GRP</title></item></channel></rss>';

/** Answers that never end, by path: what was written so far, and the moment the indexer sees the connection close. */
const trickles = new Map<string, { sent: number; closed: Promise<void> }>();
const indexer = http.createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url ?? '/', 'http://x');
  const [, kind, how, status] = pathname.split('/');
  const text = kind === 'nzb' ? NZB : kind === 'big' ? 'x'.repeat(Number(searchParams.get('bytes'))) : RSS;
  const code = Number(status) || 200;
  if (how === 'empty-gzip' || how === 'empty-deflate') {
    res.writeHead(code, { 'Content-Encoding': how.slice(6), 'Content-Length': '0' }); res.end(); return;
  }
  if (how === 'raw-deflate') { res.writeHead(code, { 'Content-Encoding': 'deflate' }); res.end(zlib.deflateRawSync(text)); return; }
  if (how === 'deflate') { res.writeHead(code, { 'Content-Encoding': 'deflate' }); res.end(zlib.deflateSync(text)); return; }
  if (how === 'trickle') { // the status, then a piece every few milliseconds, for ever
    let close = () => {};
    const seen = { sent: 0, closed: new Promise<void>((r) => { close = r; }) };
    trickles.set(pathname, seen);
    res.writeHead(code, { 'Content-Type': 'text/html' });
    const piece = Buffer.alloc(16 * 1024, 'x');
    const timer = setInterval(() => { seen.sent += piece.length; res.write(piece); }, 5);
    res.once('close', () => { clearInterval(timer); close(); });
    return;
  }
  res.writeHead(code); res.end(text);
});
let base = '';
before(async () => {
  await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(indexer.address() as { port: number }).port}`;
  savedAsLocal('FakeIndexer'); // the stand-in is on loopback: an indexer added at a local address
});
after(() => { indexer.closeAllConnections(); indexer.close(); });

const read = async (path: string, maxBytes = 1 << 20) => {
  const r = await fetchFromIndexer(base + path, { local: true, maxBytes });
  return { status: r.status, text: await r.text() };
};
/** A test that waits for the indexer to see its connection closed fails by this limit when it never does. */
const SOON = { timeout: 5000 };

for (const how of ['empty-gzip', 'empty-deflate']) {
  test(`an answer with no body that says it is packed (${how.slice(6)}) is read as empty`, async () => {
    assert.deepEqual(await read(`/rss/${how}/200`), { status: 200, text: '' });
    assert.deepEqual(await read(`/rss/${how}/404`), { status: 404, text: '' });
    // The settings' test search then says what the indexer answered, not that it could not be reached.
    const tested = await runTestSearch(fetchFromIndexer, `${base}/rss/${how}/401`, 'k', 'ua', { local: true });
    assert.equal(tested.message, 'Test search failed: the indexer answered 401 Unauthorized.');
  });
}

for (const how of ['raw-deflate', 'deflate']) {
  test(`an answer packed with deflate, ${how === 'deflate' ? 'with' : 'without'} its wrapper, is unpacked`, async () => {
    assert.deepEqual(await read(`/rss/${how}/200`), { status: 200, text: RSS });
    let nzb = '';
    await captureLogs(async () => { nzb = await grabNzb(`${base}/nzb/${how}/200`, `Deflate ${how}`, { indexerName: 'FakeIndexer' }); });
    assert.equal(nzb, NZB);
  });

  test(`the size limit counts the unpacked bytes of an answer packed with deflate (${how})`, async () => {
    assert.equal((await read(`/big/${how}/200?bytes=65536`, 65536)).text.length, 65536);
    await assert.rejects(() => read(`/big/${how}/200?bytes=65537`, 65536), (e: unknown) => e instanceof BodyTooLargeError);
  });
}

for (const status of [404, 429, 500]) {
  test(`an NZB grab answered ${status} stops reading at once and gives its connection back`, SOON, async () => {
    noneRests();
    const path = `/nzb/trickle/${status}`;
    let err: Error | undefined;
    await captureLogs(async () => {
      try { await grabNzb(base + path, `Refused ${status}`, { indexerName: 'FakeIndexer' }); } catch (e) { err = e as Error; }
    });
    assert.match(err?.message ?? '', new RegExp(`Failed to download NZB from FakeIndexer: ${status}`));
    await trickles.get(path)!.closed;
    assert.ok(trickles.get(path)!.sent < limits.nzbBytes);
  });
}

test('an answer that is discarded is let go of, and one that is read is still read whole', SOON, async () => {
  const unread = await fetchFromIndexer(`${base}/nzb/trickle/200`, { local: true, maxBytes: 1 << 20 });
  unread.discard();
  await trickles.get('/nzb/trickle/200')!.closed;
  const kept = await fetchFromIndexer(`${base}/nzb/plain/200`, { local: true, maxBytes: 1 << 20 });
  assert.equal(await kept.text(), NZB);
  kept.discard(); // after it was read: nothing left to let go of
  assert.equal(await kept.text(), NZB);
});
