// A 7z's end header is read from the archive's last article first, and the one before it when the header or the
// packed header data it points to reach back there; the last 25 articles are read only when those give no
// answer. On real archives from 7-Zip (tests/fixtures/archives/make.sh), through the 7z parser and the health
// check, with a fake news server that counts the articles read.
// Run: node --import tsx --test tests/unit/seven-zip-tail-read.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { download7zEndMetadata } from '../../src/archive/sevenZipParser.ts';
import { performHealthCheck } from '../../src/health/index.ts';
import { startFakeNntp } from '../integration/parity/fake-nntp.mjs';
import { archiveFixture, nzbWithNews, type F } from './health-nzb.ts';

const servers: Array<{ close(): Promise<void> }> = [];
after(async () => { for (const s of servers) await s.close(); });

/** `data` cut into `count` articles: the last `last` bytes long, the others of one size. */
function articles(data: Buffer, count: number, last: number): Buffer[] {
  const size = Math.ceil((data.length - last) / (count - 1));
  const pieces = Array.from({ length: count - 1 }, (_, i) => data.subarray(i * size, Math.min((i + 1) * size, data.length - last)));
  assert.ok(pieces.every(p => p.length > 0), 'every article holds bytes');
  return [...pieces, data.subarray(data.length - last)];
}

/** The 7z end header read as the health check reads it, from `parts` posted as articles 1, 2, ... in order:
 *  the result and the numbers of the articles whose bodies were read. */
async function readEnd(parts: Buffer[], password?: string) {
  const tag = `a${servers.length}`;
  const news = await startFakeNntp({ articles: new Map(parts.map((p, i) => [`${tag}-${i + 1}@fake`, p])) });
  servers.push(news);
  const segments = parts.map((p, i) => ({ messageId: `${tag}-${i + 1}@fake`, bytes: p.length, number: i + 1 }));
  const info = await download7zEndMetadata(Buffer.concat(parts.slice(0, 3)), segments, news.provider(), undefined, password);
  const read = news.state.reads.map((id: string) => Number(id.slice(tag.length + 1, -'@fake'.length)));
  return { info, read };
}

const filesOfStoredPackedHeader = ['Movie.mkv', ...Array.from({ length: 30 }, (_, i) => `Extra${String(i + 1).padStart(2, '0')}.txt`)].sort();

test('a 7z whose end header and its packed data are in the last article is read from that article alone', async () => {
  const { info, read } = await readEnd(articles(archiveFixture('stored-packed-header.7z'), 30, 600));
  assert.deepEqual(info?.files.map(f => f.name).sort(), filesOfStoredPackedHeader);
  assert.equal(info?.compression, 'stored');
  assert.deepEqual(read, [30]);
});

test('a 7z whose packed header data starts in the article before a last one of 300 bytes is read from those two', async () => {
  // stored-packed-header.7z's packed header starts 458 bytes from its end: before the last 300, in the 231 before.
  const { info, read } = await readEnd(articles(archiveFixture('stored-packed-header.7z'), 20, 300));
  assert.deepEqual(info?.files.map(f => f.name).sort(), filesOfStoredPackedHeader);
  assert.equal(info?.compression, 'stored');
  assert.deepEqual(read, [20, 19]);
});

test('a 7z whose end header itself starts in the article before the last is read from those two', async () => {
  // Its end header is 35 bytes: a last article of 20 bytes holds only its end.
  const { info, read } = await readEnd(articles(archiveFixture('stored-packed-header.7z'), 10, 20));
  assert.deepEqual(info?.files.map(f => f.name).sort(), filesOfStoredPackedHeader);
  assert.deepEqual(read, [10, 9]);
});

/** The numbers from `first` to `last`. */
const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const ascending = (read: number[]) => [...read].sort((a, b) => a - b);

test('a 7z whose start header misplaces its end header (as an obfuscated one) is read from the last 25 articles, each once', async () => {
  // NextHeaderSize says 64 bytes more than the header has: where it puts the header is packed header data, so
  // only the full read's scan finds the header.
  const data = Buffer.from(archiveFixture('stored-packed-header.7z'));
  const size = Number(data.readBigUInt64LE(20));
  data.writeBigUInt64LE(BigInt(size + 64), 20);
  assert.ok(![0x17, 0x01].includes(data[data.length - size - 64]), 'no header byte where the start header points');
  const { info, read } = await readEnd(articles(data, 30, 600));
  assert.deepEqual(info?.files.map(f => f.name).sort(), filesOfStoredPackedHeader, 'as a read of the last 25 gives it');
  assert.equal(info?.compression, 'stored');
  assert.deepEqual(ascending(read), range(6, 30));
});

test('a 7z whose packed header data reaches back three articles is read from the last 25', async () => {
  // Its packed header starts 458 bytes from its end: articles of 152 bytes put it three back.
  const { info, read } = await readEnd(articles(archiveFixture('stored-packed-header.7z'), 30, 300));
  assert.deepEqual(info?.files.map(f => f.name).sort(), filesOfStoredPackedHeader);
  assert.deepEqual(ascending(read), range(6, 30));
});

test('a 7z whose header is locked is read from its last article with the NZB\'s password', async () => {
  const { info, read } = await readEnd(articles(archiveFixture('encrypted-packed-header.7z'), 30, 600), 'secret');
  assert.deepEqual(info?.files.map(f => f.name).sort(), ['Extra01.txt', 'Movie.mkv']);
  assert.equal(info?.passwordProven, true);
  assert.deepEqual(read, [30]);
});

test('a 7z whose header is locked and with no password is read from its last article: locked', async () => {
  const { info, read } = await readEnd(articles(archiveFixture('encrypted-packed-header.7z'), 30, 600));
  assert.deepEqual(info?.files, []);
  assert.equal(info?.encrypted, true);
  assert.deepEqual(read, [30]);
});

test('a 7z whose header is locked and a password that does not open it is read from the last 25: locked', async () => {
  const { info, read } = await readEnd(articles(archiveFixture('encrypted-packed-header.7z'), 30, 600), 'not-it');
  assert.deepEqual(info?.files, []);
  assert.equal(info?.encrypted, true);
  assert.notEqual(info?.passwordProven, true);
  assert.deepEqual(ascending(read), range(6, 30));
});

/** `fixture` posted as a 7z set of three parts of different sizes (`Movie.7z.001` ...): the first 2500 bytes in 10
 *  articles, the next 1890 in 3, the rest (at most 300 bytes) in 1, as real sets put a first part, parts of
 *  another size, then the rest. */
function setOfThreeSizes(fixture: string): F[] {
  const data = archiveFixture(fixture);
  assert.ok(data.length - 4390 > 0 && data.length - 4390 <= 300, `${fixture}: a last part of 300 bytes or less`);
  return [
    { name: 'Movie.7z.001', segs: 10, data: data.subarray(0, 2500) },
    { name: 'Movie.7z.002', segs: 3, data: data.subarray(2500, 4390) },
    { name: 'Movie.7z.003', segs: 1, data: data.subarray(4390) },
  ];
}

test('the health check reads a 7z set of parts of different sizes from its last article and the one before, in the part before', async () => {
  const { url, provider, state } = await nzbWithNews(setOfThreeSizes('stored-packed-header.7z'));
  const result = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection: true, sampleCount: 3 });
  assert.equal(result.status, 'verified_stored', result.message);
  const tag = url.slice(url.lastIndexOf('/') + 1, -'.nzb'.length);
  assert.deepEqual(state.reads.map((id: string) => id.slice(tag.length + 1, -'@fake'.length)), [
    'Movie.7z.001-1', 'Movie.7z.001-2', 'Movie.7z.001-3', // the start header
    'Movie.7z.003-1', 'Movie.7z.002-3', // the end header, and the packed header data before it
  ]);
});

test('the health check reads a locked 7z with the NZB\'s password from its last article', async () => {
  // encrypted-packed-header.7z in 10 articles of 333 bytes: its packed header starts 239 bytes from its end.
  const { url, provider, state } = await nzbWithNews([{ name: 'Movie.7z', segs: 10, data: archiveFixture('encrypted-packed-header.7z') }], { password: 'secret' });
  const result = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection: true, sampleCount: 3 });
  assert.equal(result.status, 'verified_stored', result.message);
  const tag = url.slice(url.lastIndexOf('/') + 1, -'.nzb'.length);
  assert.deepEqual(state.reads.map((id: string) => id.slice(tag.length + 1, -'@fake'.length)),
    ['Movie.7z-1', 'Movie.7z-2', 'Movie.7z-3', 'Movie.7z-10']);
});

/** stored-packed-header.7z posted as a set: `Movie.7z.001` in 29 articles, then `Movie.7z.002` in one of 600 bytes
 *  that holds the whole end header and its packed data. `last`: the last article's id up to its `@`; `short`: an
 *  article id without the NZB's tag. */
async function setWithLastArticleOf600() {
  const data = archiveFixture('stored-packed-header.7z');
  const posted = await nzbWithNews([
    { name: 'Movie.7z.001', segs: 29, data: data.subarray(0, data.length - 600) },
    { name: 'Movie.7z.002', segs: 1, data: data.subarray(data.length - 600) },
  ]);
  const tag = posted.url.slice(posted.url.lastIndexOf('/') + 1, -'.nzb'.length);
  return { ...posted, last: `${tag}-Movie.7z.002-1@`, short: (id: string) => id.slice(tag.length + 1, -'@fake'.length) };
}

const startHeaderReads = ['Movie.7z.001-1', 'Movie.7z.001-2', 'Movie.7z.001-3'];

test('the health check blocks a 7z whose last article answers 430 once: the last 25 up to it, it not asked again', async () => {
  const { url, provider, state, news, last, short } = await setWithLastArticleOf600();
  news.body(last, '430 no such article', 1);
  const result = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection: true, sampleCount: 3 });
  assert.equal(result.status, 'blocked');
  assert.equal(result.message, 'Archive header unreadable');
  assert.deepEqual(state.reads.map(short), [...startHeaderReads, 'Movie.7z.002-1', ...range(6, 29).map(i => `Movie.7z.001-${i}`)]);
});

test('a 7z whose connection drops on its last article is an error, not blocked, and nothing more is read', async () => {
  const { url, provider, state, news, last, short } = await setWithLastArticleOf600();
  news.drop(last, 1);
  const result = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection: true, sampleCount: 3 });
  assert.equal(result.status, 'error', result.message);
  assert.deepEqual(state.drops.map((d: { id: string }) => short(d.id)), ['Movie.7z.002-1']);
  assert.deepEqual(state.reads.map(short), startHeaderReads);
});

for (const answer of ['400 try again', '502 no permission']) {
  test(`a 7z whose last article is answered ${answer} is an error, and the next provider is asked`, async () => {
    const { url, provider, news, last } = await setWithLastArticleOf600();
    news.body(last, answer, 1);
    const alone = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection: true, sampleCount: 3 });
    assert.equal(alone.status, 'error', alone.message);
    news.body(last, answer, 1);
    const both = await performHealthCheck(url, [provider, { ...provider, id: 'second', name: 'Second' }], 'test-agent', { archiveInspection: true, sampleCount: 3 });
    assert.equal(both.status, 'verified_stored', both.message);
  });
}

test('a 7z whose last article is not answered in 30 s is an error, and that connection is asked nothing more', async t => {
  const { url, provider, state, news, last, short } = await setWithLastArticleOf600();
  news.body(last, 'no answer', 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const checked = performHealthCheck(url, [provider], 'test-agent', { archiveInspection: true, sampleCount: 3 });
    const asks = state.asks as Array<{ id: string; conn: number; seq: number }>;
    const askedLast = () => asks.find(a => a.id.startsWith(last));
    for (let i = 0; i < 10_000 && !askedLast(); i++) await new Promise(r => setImmediate(r));
    const ask = askedLast();
    assert.ok(ask, 'the last article is asked for');
    t.mock.timers.tick(30_000); // the wait for an answer runs out
    const result = await checked;
    assert.equal(result.status, 'error', result.message);
    assert.deepEqual(asks.filter(a => a.conn === ask.conn && a.seq > ask.seq).map(a => short(a.id)), []);
    assert.deepEqual(state.reads.map(short), [...startHeaderReads, 'Movie.7z.002-1']);
  } finally {
    t.mock.timers.reset();
  }
});

test('the health check passes a 7z with an article missing among its last 25 when the samples miss it: only its last article is read', async () => {
  // A read of the last 25 would stop at the gap, find no header and block the 7z as unreadable.
  // It passes, as the short read decides it; the samples still catch a gap they land on.
  const { url, provider, state, news, short } = await setWithLastArticleOf600();
  const gap = [...news.articles.keys()].find((id: string) => id.endsWith('-Movie.7z.001-20@fake'));
  assert.ok(news.articles.delete(gap), 'article 20 of 30 is missing');
  const result = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection: true, sampleCount: 3 });
  assert.equal(result.status, 'verified_stored', result.message);
  assert.deepEqual(state.reads.map(short), [...startHeaderReads, 'Movie.7z.002-1']);
  assert.ok(!state.stats.map(short).includes('Movie.7z.001-20'), 'no sample lands on the gap');
});
