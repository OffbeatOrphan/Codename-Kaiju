// A largest size for NZBs and for indexer answers: a large but honest one is read whole, one past the limit
// stops being read at the limit and the viewer goes on to the next Source.
// Run: npm run test:unit
import './own-config.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { grabNzb } from '../../src/backends/nzbGrab.ts';
import { limits } from '../../src/limits.ts';
import { isSourceFailure } from '../../src/backends/types.ts';
import { captureLogs } from './capture-logs.ts';

const HEAD = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">';
const TAIL = '</nzb>';
const CHUNK = 'x'.repeat(64 * 1024);
let sentToBigOne = 0;
let bigOneClosed: Promise<void> = Promise.resolve();

const indexer = http.createServer((req, res) => {
  const path = req.url ?? '';
  if (path.startsWith('/honest')) { // large, as a season pack's is, and under the limit
    res.writeHead(200); res.write(HEAD);
    for (let i = 0; i < 40; i++) res.write(CHUNK); // 2.5 MB
    res.end(TAIL); return;
  }
  if (path.startsWith('/endless')) { // never stops sending
    bigOneClosed = new Promise<void>(r => res.on('close', () => r()));
    res.writeHead(200); res.write(HEAD);
    const pump = () => {
      while (!res.destroyed) {
        sentToBigOne += CHUNK.length;
        if (!res.write(CHUNK)) { res.once('drain', pump); return; }
      }
    };
    pump(); return;
  }
  res.writeHead(404); res.end();
});
await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(indexer.address() as { port: number }).port}`;
after(() => indexer.close());

let n = 0;
async function grab(path: string): Promise<{ nzb?: string; err?: Error }> {
  let nzb: string | undefined, err: Error | undefined;
  await captureLogs(async () => {
    try { nzb = await grabNzb(`${base}${path}?n=${++n}`, `Limit Test ${n}`, { indexerName: 'FakeIndexer' }); } catch (e) { err = e as Error; }
  });
  return { nzb, err };
}

test('a large but honest NZB is read whole', async () => {
  const { nzb, err } = await grab('/honest');
  assert.equal(err, undefined);
  assert.ok(nzb && nzb.length > 2_000_000 && nzb.endsWith(TAIL));
});

test('an NZB over the limit stops being read at the limit and is a Source failure', async () => {
  const saved = limits.nzbBytes;
  limits.nzbBytes = 1024 * 1024;
  try {
    sentToBigOne = 0;
    const { err } = await grab('/endless');
    assert.ok(err, 'should have thrown');
    assert.equal(isSourceFailure(err), true, err.message);
    await Promise.race([bigOneClosed, new Promise((_, rej) => setTimeout(() => rej(new Error('the connection stayed open')), 5000))]);
    assert.ok(sentToBigOne < limits.nzbBytes + 16 * 1024 * 1024, `the indexer got to send ${sentToBigOne} bytes`);
  } finally { limits.nzbBytes = saved; }
});

// Indexer answers: the capabilities, a search page and the settings' test search.
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { fetchFromIndexer } from '../../src/indexerFetch.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('FakeIndexer'); // the stand-in indexers here are on loopback: indexers added at a local address

const RSS_HEAD = '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title>';
let sentToEndlessAnswer = 0;
let answerClosed: Promise<void> = Promise.resolve();
/** A full search page, 100 releases, larger than the largest measured from a real indexer (344 KB, src/limits.ts). */
const PAGE_ITEMS = 100;
const LARGEST_MEASURED = 344 * 1024;
const FULL_PAGE = `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>x</title><newznab:response offset="0" total="${PAGE_ITEMS}"/>`
  + Array.from({ length: PAGE_ITEMS }, (_, i) => `<item><title>Synthetic.Film.${i}.2026.1080p.WEB-DL.H264-GRP</title><link>http://127.0.0.1/${i}.nzb</link>`
    + `<pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate><description>${'d'.repeat(4096)}</description><newznab:attr name="size" value="${5e9 + i}"/><newznab:attr name="category" value="2040"/></item>`).join('')
  + '</channel></rss>';
const answers = http.createServer((req, res) => {
  if ((req.url ?? '').startsWith('/full')) { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end(FULL_PAGE); return; }
  answerClosed = new Promise<void>(r => res.on('close', () => r()));
  res.writeHead(200, { 'Content-Type': 'application/xml' }); res.write(RSS_HEAD);
  const pump = () => {
    while (!res.destroyed) {
      sentToEndlessAnswer += CHUNK.length;
      if (!res.write(CHUNK)) { res.once('drain', pump); return; }
    }
  };
  pump();
});
await new Promise<void>(r => answers.listen(0, '127.0.0.1', () => r()));
const answersBase = `http://127.0.0.1:${(answers.address() as { port: number }).port}/api`;
after(() => answers.close());

async function withAnswerLimit(run: () => Promise<void>) {
  const saved = limits.indexerAnswerBytes;
  limits.indexerAnswerBytes = 1024 * 1024;
  sentToEndlessAnswer = 0;
  try {
    await run();
    await Promise.race([answerClosed, new Promise((_, rej) => setTimeout(() => rej(new Error('the connection stayed open')), 5000))]);
    assert.ok(sentToEndlessAnswer < 32 * 1024 * 1024, `the indexer got to send ${sentToEndlessAnswer} bytes`);
  } finally { limits.indexerAnswerBytes = saved; }
}

test('an indexer answer over the limit stops being read: the capabilities', () => withAnswerLimit(async () => {
  await assert.rejects(() => captureLogs(() => fetchIndexerCaps(answersBase, 'k', true)));
}));

test('an indexer answer over the limit stops being read: a search page', () => withAnswerLimit(async () => {
  const searcher = new UsenetSearcher({ name: 'FakeIndexer', url: answersBase, apiKey: 'k' } as any);
  let found: unknown[] | undefined, failed: unknown;
  await captureLogs(async () => { try { found = await searcher.search('anything'); } catch (e) { failed = e; } });
  assert.ok(failed || (found ?? []).length === 0, 'nothing is taken from an answer past the limit');
}));

test('an indexer answer over the limit stops being read: the settings test search', () => withAnswerLimit(async () => {
  const r = await runTestSearch(fetchFromIndexer, answersBase, 'k', 'ua', { local: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /larger than/);
}));

test('a large but honest indexer answer is read whole: the settings test search and a search page', async () => {
  assert.ok(Buffer.byteLength(FULL_PAGE) > LARGEST_MEASURED, `${Buffer.byteLength(FULL_PAGE)} bytes, at least the largest measured`);
  const full = answersBase.replace('/api', '/full');
  const r = await runTestSearch(fetchFromIndexer, full, 'k', 'ua', { local: true });
  assert.equal(r.ok, true, r.message);
  let found: { title: string }[] = [];
  await captureLogs(async () => { found = await new UsenetSearcher({ name: 'FakeIndexer', url: full, apiKey: 'k' } as any).search('anything'); });
  assert.equal(found.length, PAGE_ITEMS, 'every release of the page, the last one too');
});
