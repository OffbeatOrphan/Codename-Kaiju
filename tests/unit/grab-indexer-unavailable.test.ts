// An indexer that doesn't hand over the NZB (429, 5xx, network
// error) is not a bad Source. The grab throws a plain error for those, so the
// player gets the failure video and the Source stays alive. Only bad NZB
// content (an invalid body) or a link the indexer says is gone (404, or an
// error payload with Newznab code 300, no such item) is a Source failure.
// Run: npm run test:unit
import './own-config.ts';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { grabNzb, walkGrab } from '../../src/backends/nzbGrab.ts';
import { fetchFromIndexer } from '../../src/indexerFetch.ts';
import { createIndexerRoutes } from '../../src/routes/indexers.ts';
import { isIndexerUnavailableMessage, pruneIndexerUnavailableMarks } from '../../src/play/utils.ts';
import { captureLogs } from './capture-logs.ts';
import { isSourceFailure } from '../../src/backends/types.ts';
import { noneRests, savedAsLocal } from './local-indexers.ts';
savedAsLocal('FakeIndexer'); // the stand-in indexers here are on loopback: indexers added at a local address

const VALID_NZB = `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file subject="&quot;a.mkv&quot;"><segments><segment bytes="1" number="1">a@fake</segment></segments></file></nzb>`;

// Fake indexer: the path picks the reply.
const ERROR_WORDS: Record<string, string> = {
  100: 'Incorrect user credentials', 102: 'Account suspended', 300: 'No such item', 500: 'Request limit reached', 501: 'Download limit reached', 900: 'Unknown error',
};
const indexer = http.createServer((req, res) => {
  const path = req.url ?? '';
  if (path.startsWith('/ok')) { res.writeHead(200, { 'Content-Type': 'application/x-nzb' }); res.end(VALID_NZB); return; }
  if (path.startsWith('/429')) { res.writeHead(429, { 'Retry-After': '60' }); res.end('Too Many Requests'); return; }
  if (path.startsWith('/503')) { res.writeHead(503); res.end('maintenance'); return; }
  if (path.startsWith('/html')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>login please</html>'); return; }
  if (path.startsWith('/unclosed-errors')) { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end('<error '.repeat(15_000)); return; }
  if (path.startsWith('/unclosed-quote')) { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end('<error description="' + 'a'.repeat(50_000)); return; }
  if (path.startsWith('/quoted-gt-300')) { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end('<?xml version="1.0"?><error description="age > 3000 days: item gone" code="300"/>'); return; }
  if (path.startsWith('/quoted-gt-100')) { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end('<?xml version="1.0"?><error code="100" description="requests > 100/day"/>'); return; }
  // An error payload (200 with a Newznab <error>): /apierror/<code>. Its words are not in the link: what a link holds is
  // taken out of the indexer's words.
  const apiError = path.match(/^\/apierror\/(\d+)/);
  if (apiError) { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end(`<?xml version="1.0"?><error code="${apiError[1]}" description="${ERROR_WORDS[apiError[1]]}"/>`); return; }
  res.writeHead(404); res.end();
});
await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(indexer.address() as { port: number }).port}`;
after(() => indexer.close());
beforeEach(noneRests);

async function postAddIndexer(url: string): Promise<{ status: number; json: { ok: boolean; message: string } }> {
  const app = express();
  app.use(express.json());
  app.use('/api/indexers', createIndexerRoutes({
    getIndexers: () => [],
    addIndexer: ix => ({ ...ix, enabled: true }),
    fetchIndexerCaps: async () => undefined,
    fetchFromIndexer,
  }));
  const srv = http.createServer(app);
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const port = (srv.address() as { port: number }).port;
    const r = await fetch(`http://127.0.0.1:${port}/api/indexers/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Added', url, apiKey: 'k' }),
    });
    return { status: r.status, json: await r.json() as { ok: boolean; message: string } };
  } finally {
    srv.close();
  }
}

let n = 0;
/** Grab with the console captured (the grab logs every step). Returns the NZB text or the error. */
async function grab(url: string): Promise<{ nzb?: string; err?: Error; logs: string }> {
  let nzb: string | undefined, err: Error | undefined;
  const logs = await captureLogs(async () => {
    try { nzb = await grabNzb(url, `Grab Test ${n}`, { indexerName: 'FakeIndexer' }); } catch (e) { err = e as Error; }
  });
  return { nzb, err, logs };
}
const grabPath = (path: string) => grab(`${base}${path}?n=${++n}`);

async function failure(path: string): Promise<Error> {
  const { err } = await grabPath(path);
  assert.ok(err, `${path} should have thrown`);
  return err;
}

test('a good NZB comes back as text', async () => {
  assert.equal((await grabPath('/ok')).nzb, VALID_NZB);
});

test('walkGrab handles a non-string indexer name without throwing', async () => {
  const { configData } = await import('../../src/config/index.ts');
  const { getCachedNzbContent } = await import('../../src/health/nzbContentCache.ts');
  const prev = configData.indexers;
  configData.indexers = [...prev, { name: 123 as unknown as string, url: base, apiKey: 'k', enabled: true, local: true }];
  try {
    const url = `${base}/ok?n=${++n}`;
    await captureLogs(async () => {
      await walkGrab(url, `Odd Name Test ${n}`, { indexerName: 123 as unknown as string });
    });
    assert.equal(await getCachedNzbContent(url), VALID_NZB);
  } finally {
    configData.indexers = prev;
  }
});

test('indexer 429: a plain error, not a Source failure', async () => {
  const err = await failure('/429');
  assert.equal(isSourceFailure(err), false, err.message);
  assert.match(err.message, /FakeIndexer.*429/);
});

test('indexer 5xx: a plain error, not a Source failure', async () => {
  const err = await failure('/503');
  assert.equal(isSourceFailure(err), false, err.message);
  assert.match(err.message, /503/);
});

test('indexer unreachable: a plain error, not a Source failure', async () => {
  const closed = http.createServer();
  await new Promise<void>(r => closed.listen(0, '127.0.0.1', () => r()));
  const port = (closed.address() as { port: number }).port;
  await new Promise<void>(r => closed.close(() => r()));
  const { err } = await grab(`http://127.0.0.1:${port}/x.nzb`);
  assert.ok(err, 'should have thrown');
  assert.equal(isSourceFailure(err), false, err.message);
  assert.match(err.message, /FakeIndexer/, 'the error names the indexer');
});

test('a body that is not an NZB is still a Source failure', async () => {
  const err = await failure('/html');
  assert.equal(isSourceFailure(err), true, err.message);
});

test('a large reply with repeated unclosed error tags is rejected promptly', async () => {
  const started = performance.now();
  let err: unknown;
  await captureLogs(async () => {
    try { await walkGrab(`${base}/unclosed-errors?n=${++n}`, `Unclosed ${n}`, { indexerName: 'FakeIndexer' }); } catch (e) { err = e; }
  });
  const elapsedMs = performance.now() - started;
  assert.ok(err instanceof Error);
  assert.equal(isSourceFailure(err), false, err.message);
  assert.ok(elapsedMs < 250, `walkGrab took ${Math.round(elapsedMs)} ms`);

  const testStart = performance.now();
  const added = await postAddIndexer(`${base}/unclosed-errors`);
  const testElapsedMs = performance.now() - testStart;
  assert.equal(added.status, 422);
  assert.equal(added.json.ok, false);
  assert.ok(testElapsedMs < 250, `POST /api/indexers/add took ${Math.round(testElapsedMs)} ms`);

  const unclosedStart = performance.now();
  const unclosedErr = await failure('/unclosed-quote');
  assert.equal(isSourceFailure(unclosedErr), false, unclosedErr.message);
  assert.ok(performance.now() - unclosedStart < 250);
});

test('an error tag whose quoted description contains ">" keeps both description and trailing code', async () => {
  let caught: unknown;
  await captureLogs(async () => {
    try {
      await walkGrab(`${base}/quoted-gt-300?n=${++n}`, `Quoted Gt ${n}`, { indexerName: 'FakeIndexer' });
    } catch (e) {
      caught = e;
    }
  });
  assert.ok(caught instanceof Error, 'expected walkGrab to throw');
  assert.equal(isSourceFailure(caught), true, caught.message);
  assert.match(caught.message, /code 300.*age > 3000 days: item gone/);

  const added = await postAddIndexer(`${base}/quoted-gt-100`);
  assert.equal(added.status, 422);
  assert.equal(added.json.ok, false);
  assert.match(added.json.message, /requests > 100\/day/);
});

// A 200 with a Newznab error payload is sorted by its code, as an HTTP answer is by its status.
test('an error payload with code 300 (no such item) is a Source failure: the link is gone', async () => {
  const err = await failure('/apierror/300');
  assert.equal(isSourceFailure(err), true, err.message);
  assert.match(err.message, /No such item/);
});

// A code-300 mark has words of its own, so the load can drop the general words, which
// a saved mark may hold for every error payload, a refusal included, and keep this one.
test('a dead mark for an error payload with code 300 is kept when the dead cache loads', async () => {
  const err = await failure('/apierror/300');
  assert.equal(err.message, 'Indexer says the NZB is gone (code 300): No such item');
  const mark = { title: 't', indexerName: 'x', error: { message: err.message, isBadSource: true }, createdAt: 1, expiresAt: 0 };
  const { kept, dropped } = pruneIndexerUnavailableMarks({ 'https://indexer.example/getnzb/gone.nzb': mark });
  assert.deepEqual(dropped, []);
  assert.deepEqual(Object.keys(kept), ['https://indexer.example/getnzb/gone.nzb']);
});

for (const [code, description] of Object.entries(ERROR_WORDS).filter(([code]) => code !== '300')) {
  test(`an error payload with code ${code} (${description}) is a refusal: a plain error, not a Source failure`, async () => {
    const err = await failure(`/apierror/${code}`);
    assert.equal(isSourceFailure(err), false, err.message);
    assert.match(err.message, new RegExp(`FakeIndexer.*${description}`), 'the error names the indexer and its words');
  });
}

test('stored dead marks from an unavailable indexer are recognised, bad-Source ones are not', () => {
  // Messages as a saved dead-nzbs.json may hold them (the 500's indexer named
  // NZBgeek here).
  for (const m of [
    'Failed to download NZB from altHUB: 429 Too Many Requests',
    'Failed to download NZB from NZBgeek: 500 Internal Server Error',
    'NZB download failed for DrunkenSlug: fetch failed',
    'Failed to download NZB from NinjaCentral: 403 Forbidden',
    'NZB download timed out after 30s for altHUB',
    // Earlier builds wrote these words for every error payload, a refusal included.
    'Indexer returned error: Incorrect user credentials',
  ]) assert.equal(isIndexerUnavailableMessage(m), true, m);
  for (const m of [
    'Invalid NZB content received (1234 bytes)',
    'Indexer says the NZB is gone (code 300): No such item',
    'Health check: blocked',
    'NZBDav download failed: Article with message-id x@y not found.',
    'AltMount could not process the Source: {"error":{"code":"INTERNAL_SERVER_ERROR"}}',
    'Failed to download NZB from altHUB: 404 Not Found',
  ]) assert.equal(isIndexerUnavailableMessage(m), false, m);
});

test('loading the dead cache drops the indexer-caused marks and keeps the rest', () => {
  const mark = (message: string) => ({ title: 't', indexerName: 'x', error: { message, isBadSource: true }, createdAt: 1, expiresAt: 0 });
  const stored = {
    'https://api.althub.co.za/getnzb/a.nzb': mark('Failed to download NZB from altHUB: 429 Too Many Requests'),
    'https://api.nzbgeek.info/getnzb/b.nzb': mark('Failed to download NZB from NZBgeek: 500 Internal Server Error'),
    'https://drunkenslug.com/getnzb/c.nzb::S02E03': mark('NZB download failed for DrunkenSlug: fetch failed'),
    'https://ninjacentral.co.za/getnzb/d.nzb': mark('NZBDav download failed: Article with message-id x@y not found.'),
    'https://ninjacentral.co.za/getnzb/e.nzb': mark('Health check: blocked'),
    'https://ninjacentral.co.za/getnzb/f.nzb': mark('Invalid NZB content received (120 bytes)'),
  };
  const { kept, dropped } = pruneIndexerUnavailableMarks(stored);
  assert.deepEqual(dropped.sort(), ['https://api.althub.co.za/getnzb/a.nzb', 'https://api.nzbgeek.info/getnzb/b.nzb', 'https://drunkenslug.com/getnzb/c.nzb::S02E03']);
  assert.deepEqual(Object.keys(kept).sort(), ['https://ninjacentral.co.za/getnzb/d.nzb', 'https://ninjacentral.co.za/getnzb/e.nzb', 'https://ninjacentral.co.za/getnzb/f.nzb']);
});
