// Every request to an indexer goes straight to it, and reads at most a set size and follows at most 5 redirects: an NZB
// grab (src/indexerFetch.ts's fetchFromIndexer), and the searches, the capabilities and the
// settings' test search. Each limit is tested at four points: nothing, one under, exactly at, and one over.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-fetch-limits.test.ts
import './own-config.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { limits } from '../../src/limits.ts';
import { fetchFromIndexer, MAX_REDIRECTS } from '../../src/indexerFetch.ts';
import { grabNzb } from '../../src/backends/nzbGrab.ts';
import { isSourceFailure } from '../../src/backends/types.ts';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { bindDetailedLog, cleanLog } from '../../src/utils/appLog.ts';
import { captureLogs } from './capture-logs.ts';
import { savedAsLocal } from './local-indexers.ts';

const CAP = 64 * 1024;
const SIZES = [0, CAP - 1, CAP, CAP + 1] as const;
/** How an answer is sent: with its length up front, in pieces without one, or gzip-compressed, in pieces or with its
 *  small packed length up front (the cap counts the bytes after unpacking, so a small compressed answer that unpacks past
 *  the cap is still stopped, whatever length it declares). */
const SENDINGS = ['with-length', 'in-pieces', 'gzip', 'gzip-with-length'] as const;

const NZB_HEAD = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><!--';
const NZB_TAIL = '--></nzb>';
const RSS_HEAD = '<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>x</title>'
  + '<item><title>Synthetic.Film.2026.1080p.WEB-DL.H264-GRP</title><link>http://127.0.0.1/1.nzb</link>'
  + '<pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate><description>';
const RSS_TAIL = '</description><newznab:attr name="size" value="5000000000"/><newznab:attr name="category" value="2040"/></item></channel></rss>';
const CAPS_HEAD = '<?xml version="1.0"?><caps><searching><search available="yes"/><movie-search available="yes" supportedParams="q,imdbid"/>'
  + '<tv-search available="yes" supportedParams="q,season,ep"/></searching><!--';
const CAPS_TAIL = '--></caps>';

/** A body of exactly `bytes` bytes: the head, filler, the tail (empty for 0). */
function bodyOf(kind: string, bytes: number): string {
  if (bytes === 0) return '';
  const [head, tail] = kind === 'nzb' ? [NZB_HEAD, NZB_TAIL] : kind === 'caps' ? [CAPS_HEAD, CAPS_TAIL] : [RSS_HEAD, RSS_TAIL];
  return head + 'x'.repeat(bytes - head.length - tail.length) + tail;
}

const asked: string[] = [];
const indexer = http.createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  asked.push(path);
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'hops') { // /hops/<left>/<rest...>: redirects <left> more times, then is /<rest>
    const left = Number(parts[1]);
    const rest = parts.slice(2).join('/');
    res.writeHead(302, { Location: left > 1 ? `/hops/${left - 1}/${rest}` : `/${rest}` }); res.end(); return;
  }
  if (parts[0] === 'to') { res.writeHead(302, { Location: decodeURIComponent(parts[1]) }); res.end(); return; }
  if (parts[0] === 'redirected') { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end(bodyOf('rss', 1000)); return; }
  if (parts[0] === 'hang') return; // never answers
  // /<kind>/<bytes>/<sending>
  const [kind, bytes, sending] = parts;
  const body = Buffer.from(bodyOf(kind, Number(bytes)));
  if (sending === 'gzip') {
    const packed = zlib.gzipSync(body);
    res.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Encoding': 'gzip' });
    res.write(packed.subarray(0, 10)); res.end(packed.subarray(10)); return;
  }
  if (sending === 'gzip-with-length') {
    const packed = zlib.gzipSync(body);
    res.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Encoding': 'gzip', 'Content-Length': String(packed.length) });
    res.end(packed); return;
  }
  if (sending === 'in-pieces') {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.write(body.subarray(0, body.length >> 1)); res.end(body.subarray(body.length >> 1)); return;
  }
  res.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Length': String(body.length) }); res.end(body);
});
let base = '';
const saved = { nzb: limits.nzbBytes, answer: limits.indexerAnswerBytes };
before(async () => {
  await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(indexer.address() as { port: number }).port}`;
  limits.nzbBytes = CAP;
  limits.indexerAnswerBytes = CAP;
  savedAsLocal('FakeIndexer'); // the stand-in is on loopback: an indexer added at a local address
});
after(() => {
  limits.nzbBytes = saved.nzb; limits.indexerAnswerBytes = saved.answer;
  indexer.close(); indexer.closeAllConnections?.();
});

let n = 0;
async function grab(url: string): Promise<{ nzb?: string; err?: Error }> {
  let nzb: string | undefined, err: Error | undefined;
  await captureLogs(async () => {
    try { nzb = await grabNzb(`${url}?n=${++n}`, `Limit Test ${n}`, { indexerName: 'FakeIndexer' }); } catch (e) { err = e as Error; }
  });
  return { nzb, err };
}
async function search(url: string): Promise<{ found: number; failure?: string }> {
  const searcher = new UsenetSearcher({ name: 'FakeIndexer', url, apiKey: 'k' } as any);
  let found: unknown[] = [];
  await captureLogs(async () => { found = await searcher.search('anything'); });
  return { found: found.length, failure: searcher.failure() };
}

// --- Download size: 0, one under the limit, exactly at it, one over ---

for (const sending of SENDINGS) {
  for (const bytes of SIZES) {
    test(`an NZB grab of ${bytes} bytes (limit ${CAP}, sent ${sending}) ${bytes === CAP + 1 ? 'stops at the limit and skips the Source' : bytes === 0 ? 'is no NZB' : 'is read whole'}`, async () => {
      const { nzb, err } = await grab(`${base}/nzb/${bytes}/${sending}`);
      if (bytes === CAP + 1) {
        assert.ok(err && isSourceFailure(err), `a Source failure, got ${err?.message}`);
        assert.match(err.message, /larger than the limit/);
      } else if (bytes === 0) {
        assert.ok(err && isSourceFailure(err), `a Source failure, got ${err?.message}`);
        assert.match(err.message, /Invalid NZB content received \(0 bytes\)/);
      } else {
        assert.equal(err, undefined, err?.message);
        assert.equal(nzb?.length, bytes);
      }
    });

    test(`a search answer of ${bytes} bytes (limit ${CAP}, sent ${sending}) ${bytes === CAP + 1 ? 'stops at the limit and says why' : bytes === 0 ? 'finds nothing' : 'is read whole'}`, async () => {
      const { found, failure } = await search(`${base}/rss/${bytes}/${sending}`);
      if (bytes === CAP + 1) {
        assert.equal(found, 0);
        assert.match(failure ?? '', /larger than/);
      } else if (bytes === 0) {
        assert.equal(found, 0);
        assert.doesNotMatch(failure ?? '', /larger than/);
      } else {
        assert.equal(found, 1, failure);
      }
    });

    test(`the settings' test search with an answer of ${bytes} bytes (limit ${CAP}, sent ${sending})`, async () => {
      const r = await runTestSearch(fetchFromIndexer, `${base}/rss/${bytes}/${sending}`, 'k', 'ua', { local: true });
      if (bytes === CAP + 1) { assert.equal(r.ok, false); assert.match(r.message, /larger than the app reads/); }
      else if (bytes === 0) { assert.equal(r.ok, false); assert.match(r.message, /didn't answer as a Newznab indexer/); }
      else { assert.equal(r.ok, true, r.message); assert.equal(r.results, 1); }
    });

    test(`the capabilities answer of ${bytes} bytes (limit ${CAP}, sent ${sending})`, async () => {
      const ask = () => captureLogs(() => fetchIndexerCaps(`${base}/caps/${bytes}/${sending}`, 'k', true));
      if (bytes === CAP + 1) await assert.rejects(ask, /maxContentLength/);
      else if (bytes === 0) await assert.rejects(ask, (e: Error) => !/maxContentLength/.test(e.message));
      else await ask();
    });
  }
}

// --- Redirects: 0, 4 and 5 are followed, a 6th is not ---

test('the redirect limit is 5', () => assert.equal(MAX_REDIRECTS, 5));

const hopsTo = (k: number, rest: string) => (k === 0 ? `${base}/${rest}` : `${base}/hops/${k}/${rest}`);

for (const hops of [0, 4, 5, 6]) {
  const followed = hops <= MAX_REDIRECTS;
  test(`an NZB grab behind ${hops} redirects ${followed ? 'is read' : 'stops at the 6th and is not read'}`, async () => {
    asked.length = 0;
    const { nzb, err } = await grab(hopsTo(hops, 'nzb/1000/with-length'));
    if (followed) { assert.equal(err, undefined, err?.message); assert.equal(nzb?.length, 1000); }
    else {
      assert.ok(err, 'should have failed');
      assert.equal(asked.includes('/nzb/1000/with-length'), false, 'the 6th redirect was not followed');
    }
    assert.equal(asked.filter(p => p.startsWith('/hops/')).length, Math.min(hops, MAX_REDIRECTS + 1));
  });

  test(`a search behind ${hops} redirects ${followed ? 'is read' : 'stops at the 6th and says why'}`, async () => {
    asked.length = 0;
    const { found, failure } = await search(hopsTo(hops, 'rss/1000/with-length'));
    if (followed) assert.equal(found, 1, failure);
    else {
      assert.equal(found, 0);
      assert.match(failure ?? '', /redirect/i);
      assert.equal(asked.includes('/rss/1000/with-length'), false, 'the 6th redirect was not followed');
    }
  });

  test(`the settings' test search behind ${hops} redirects ${followed ? 'passes' : 'fails'}`, async () => {
    const r = await runTestSearch(fetchFromIndexer, hopsTo(hops, 'rss/1000/with-length'), 'k', 'ua', { local: true });
    assert.equal(r.ok, followed, r.message);
  });

  test(`the capabilities behind ${hops} redirects ${followed ? 'are read' : 'are not'}`, async () => {
    const ask = () => captureLogs(() => fetchIndexerCaps(hopsTo(hops, 'caps/1000/with-length'), 'k', true));
    if (followed) await ask(); else await assert.rejects(ask, /redirect/i);
  });
}

// --- Every search (by name, a film's, a show's), its first page and its later pages, is held to the same limits ---

/** A page of a film or show search: one release of `total`, padded to past the cap when `big`. */
function pageOf(offset: number, big: boolean): string {
  const head = `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>x</title>`
    + `<newznab:response offset="${offset}" total="2"/><item><title>Synthetic.Release.${offset}.2026.1080p.WEB-DL-GRP</title>`
    + `<link>http://127.0.0.1/${offset}.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate><description>`;
  const tail = '</description><newznab:attr name="size" value="5000000000"/></item></channel></rss>';
  return head + (big ? 'x'.repeat(CAP + 1 - head.length - tail.length) : '') + tail;
}
const pagesAsked: string[] = [];
// /<first>/<later>/api: how the first page and the later ones answer: `ok`, `big` (past the cap) or `hops<n>` (behind n
// redirects); a redirect keeps the query. /r<n>/<rest>: n more redirects, then /<rest>.
const pages = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  if (/^r\d+$/.test(parts[0])) {
    const left = Number(parts[0].slice(1)), rest = '/' + parts.slice(1).join('/');
    res.writeHead(302, { Location: (left > 1 ? `/r${left - 1}${rest}` : rest) + url.search }); res.end(); return;
  }
  const [first, later] = parts;
  const offset = Number(url.searchParams.get('offset') ?? 0);
  const mode = offset ? later : first;
  if (mode.startsWith('hops')) {
    const n = Number(mode.slice(4)), target = offset ? `/${first}/ok/api` : `/ok/${later}/api`;
    res.writeHead(302, { Location: (n > 1 ? `/r${n - 1}${target}` : target) + url.search }); res.end(); return;
  }
  pagesAsked.push(`${url.searchParams.get('t')}@${offset}`);
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  res.end(pageOf(offset, mode === 'big'));
});
let pagesBase = '';
before(async () => {
  await new Promise<void>(r => pages.listen(0, '127.0.0.1', () => r()));
  pagesBase = `http://127.0.0.1:${(pages.address() as { port: number }).port}`;
});
after(() => { pages.close(); pages.closeAllConnections?.(); });

const WAYS = {
  'name search': (s: UsenetSearcher) => s.search('anything'),
  'film search': (s: UsenetSearcher) => s.searchMovie('tt0000001', 'Synthetic Film'),
  'show search': (s: UsenetSearcher) => s.searchTVShow('tt0000001', 'Synthetic Show', 1, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { includePacks: false }),
};
async function byWay(way: keyof typeof WAYS, first: string, later: string): Promise<{ found: number; failure?: string; asked: string[] }> {
  pagesAsked.length = 0;
  const searcher = new UsenetSearcher({ name: 'FakeIndexer', url: `${pagesBase}/${first}/${later}/api`, apiKey: 'k', pagination: true, maxPages: 1 } as any);
  let found: unknown[] = [];
  await captureLogs(async () => { found = await WAYS[way](searcher); });
  return { found: found.length, failure: searcher.failure(), asked: [...pagesAsked] };
}

for (const way of Object.keys(WAYS) as (keyof typeof WAYS)[]) {
  test(`a ${way}: both pages are read when each is within the limits`, async () => {
    const r = await byWay(way, 'ok', 'ok');
    assert.equal(r.found, 2, r.failure);
    const r5 = await byWay(way, 'hops5', 'hops5');
    assert.equal(r5.found, 2, `behind 5 redirects each: ${r5.failure}`);
  });
  test(`a ${way}: a first page past the size limit is not read, and the page says why`, async () => {
    const r = await byWay(way, 'big', 'ok');
    assert.equal(r.found, 0);
    assert.match(r.failure ?? '', /larger than/);
  });
  test(`a ${way}: a first page behind 6 redirects is not read, and the page says why`, async () => {
    const r = await byWay(way, 'hops6', 'ok');
    assert.equal(r.found, 0);
    assert.deepEqual(r.asked, [], 'the 6th redirect was not followed');
    assert.match(r.failure ?? '', /redirect/i);
  });
  test(`a ${way}: a later page past the size limit adds nothing`, async () => {
    const r = await byWay(way, 'ok', 'big');
    assert.equal(r.found, 1, 'only the first page');
    assert.equal(r.asked.length, 2, 'the later page was asked');
  });
  test(`a ${way}: a later page behind 6 redirects adds nothing`, async () => {
    const r = await byWay(way, 'ok', 'hops6');
    assert.equal(r.found, 1, 'only the first page');
    assert.equal(r.asked.length, 1, 'the 6th redirect was not followed');
  });
}

// --- Only web addresses, on the first address and on every redirect ---

const NOT_WEB = ['file:///etc/hosts', 'ftp://127.0.0.1/x', 'data:text/xml,<caps/>'];
for (const address of NOT_WEB) {
  const scheme = address.split(':')[0];
  test(`a ${scheme}: address is never fetched, by a grab or by the capabilities`, async () => {
    await assert.rejects(() => fetchFromIndexer(address), /http or https/);
    await assert.rejects(() => captureLogs(() => fetchIndexerCaps(address, 'k')), /http or https/);
  });
  test(`a redirect to a ${scheme}: address is not followed, by a grab or by a search`, async () => {
    const to = `${base}/to/${encodeURIComponent(address)}`;
    await assert.rejects(() => fetchFromIndexer(to, { local: true }), /http or https/);
    const { found, failure } = await search(to);
    assert.equal(found, 0);
    assert.match(failure ?? '', /http or https/);
  });
}

// --- A stop ends a request with its own reason ---

test('an already-stopped request rejects with the stop\'s reason and never reaches the indexer', async () => {
  asked.length = 0;
  const reason = new Error('the Walk ended');
  await assert.rejects(() => fetchFromIndexer(`${base}/nzb/1000/with-length`, { signal: AbortSignal.abort(reason), local: true }), (e: unknown) => e === reason);
  assert.deepEqual(asked, []);
});

test('a request that times out rejects as a TimeoutError', async () => {
  await assert.rejects(() => fetchFromIndexer(`${base}/hang`, { signal: AbortSignal.timeout(100), local: true }), { name: 'TimeoutError' });
});

test('a redirect logs only the origin, leaving out its path even when Field Notes is on', async () => {
  const secretPath = '/redirected/UNSAVED-KEY-987654321/step2';
  const to = `${base}/to/${encodeURIComponent(secretPath)}`;
  let result: Awaited<ReturnType<typeof runTestSearch>> | undefined;
  const logs = await captureLogs(async () => {
    result = await runTestSearch(fetchFromIndexer, to, 'UNSAVED-KEY-987654321', 'ua', { local: true });
  });
  assert.equal(result?.ok, true, result?.message);
  assert.match(logs, new RegExp(`Redirect 302 → ${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(logs, /UNSAVED-KEY-987654321/);
  bindDetailedLog(() => true);
  try {
    assert.doesNotMatch(cleanLog(logs), /UNSAVED-KEY-987654321/);
  } finally {
    bindDetailedLog(() => false);
  }
});
