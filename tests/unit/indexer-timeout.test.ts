// Per-indexer search timeouts (timeout / timeoutEnabled) are gone: every indexer uses
// DEFAULT_INDEXER_TIMEOUT_SECONDS (15s), or SEARCH_TIMEOUT when set. Pagination and maxPages stay.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-timeout.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { createIndexerRoutes } from '../../src/routes/indexers.ts';
import { DEFAULT_INDEXER_TIMEOUT_SECONDS, type UsenetIndexer } from '../../src/types.ts';
import { captureLogs } from './capture-logs.ts';

const EMPTY_RSS = '<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="0"/></channel></rss>';

const servers: http.Server[] = [];
const hungSockets: http.ServerResponse[] = [];
const savedSearchTimeout = process.env.SEARCH_TIMEOUT;

after(() => {
  if (savedSearchTimeout === undefined) delete process.env.SEARCH_TIMEOUT;
  else process.env.SEARCH_TIMEOUT = savedSearchTimeout;
  for (const r of hungSockets.splice(0)) r.socket?.destroy();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

async function listen(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  servers.push(s);
  const { port } = s.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

test('UsenetSearcher ignores per-indexer timeout/timeoutEnabled and uses the fixed default (15s)', async () => {
  delete process.env.SEARCH_TIMEOUT;
  const base = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(EMPTY_RSS);
  });
  const legacyIndexer = {
    name: 'Legacy',
    url: `${base}/api`,
    apiKey: 'k',
    enabled: true,
    timeoutEnabled: false,
    timeout: 45,
  } as unknown as UsenetIndexer;

  const logs = await captureLogs(() => new UsenetSearcher(legacyIndexer).search('Synthetic Query'));
  assert.ok(
    logs.includes(`[timeout=${DEFAULT_INDEXER_TIMEOUT_SECONDS}s]`),
    `expected [timeout=${DEFAULT_INDEXER_TIMEOUT_SECONDS}s] in logs, got:\n${logs}`,
  );
  assert.ok(!logs.includes('[timeout=disabled]') && !logs.includes('[timeout=45s]'), 'legacy per-indexer timeout is ignored');
});

test('UsenetSearcher honors SEARCH_TIMEOUT over legacy per-indexer timeout', async () => {
  const base = await listen((_req, res) => {
    hungSockets.push(res);
  });
  process.env.SEARCH_TIMEOUT = '1';
  try {
    const legacyIndexer = {
      name: 'SlowLegacy',
      url: `${base}/api`,
      apiKey: 'k',
      enabled: true,
      timeoutEnabled: true,
      timeout: 2,
    } as unknown as UsenetIndexer;

    const searcher = new UsenetSearcher(legacyIndexer);
    const logs = await captureLogs(() => searcher.search('Synthetic Query'));
    assert.equal(searcher.timedOut, true, 'request timed out under SEARCH_TIMEOUT=1');
    assert.ok(logs.includes('[timeout=1s]'), `expected [timeout=1s] in logs, got:\n${logs}`);
  } finally {
    delete process.env.SEARCH_TIMEOUT;
  }
});

test('POST and GET /api/indexers keep pagination/maxPages and ignore per-indexer timeout fields', async () => {
  const saved: UsenetIndexer[] = [];
  const app = express();
  app.use(express.json());
  app.use('/api/indexers', createIndexerRoutes({
    getIndexers: () => saved,
    addIndexer: (ix) => {
      const added = { ...ix, enabled: true };
      saved.push(added);
      return added;
    },
    fetchIndexerCaps: async () => undefined,
    fetchFromIndexer: async () => { throw new Error('unused'); },
  }));
  const base = await listen(app);

  const post = await fetch(`${base}/api/indexers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Paged',
      url: 'https://paged.example',
      apiKey: 'k',
      pagination: true,
      maxPages: 4,
      timeoutEnabled: false,
      timeout: 99,
    }),
  });
  assert.equal(post.status, 201);
  const created = await post.json() as Record<string, unknown>;
  assert.equal(created.pagination, true);
  assert.equal(created.maxPages, 4);
  assert.equal('timeout' in created, false, 'POST response omits timeout');
  assert.equal('timeoutEnabled' in created, false, 'POST response omits timeoutEnabled');
  assert.equal('timeout' in saved[0], false, 'stored indexer omits timeout');
  assert.equal('timeoutEnabled' in saved[0], false, 'stored indexer omits timeoutEnabled');

  const list = await (await fetch(`${base}/api/indexers`)).json() as Record<string, unknown>[];
  assert.equal(list[0].pagination, true);
  assert.equal(list[0].maxPages, 4);
  assert.equal('timeout' in list[0], false, 'GET response omits timeout');
  assert.equal('timeoutEnabled' in list[0], false, 'GET response omits timeoutEnabled');
});
