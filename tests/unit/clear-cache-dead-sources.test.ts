// POST /api/status/clear-cache forgets remembered dead Sources in memory and on disk.
// Run: node --import tsx --test --test-force-exit tests/unit/clear-cache-dead-sources.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type net from 'node:net';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';

const redirected = redirectConfigDir('ck-clear-dead-');
const { remember, recall, clearReadyCache, forgetDeadSources } = await import('../../src/play/index.ts');
const { createStatusRoutes } = await import('../../src/routes/status.ts');

const { cachesOf } = await import('../../src/status/caches.ts');

const app = express();
app.use(express.json());
app.use('/api/status', createStatusRoutes({
  version: '0.6.0-test',
  caches: cachesOf({ count: () => ({ titles: 0, searches: 0 }), clear: () => {} }),
  profileNameOf: () => undefined,
}));

const server = app.listen(0, '127.0.0.1');
let base = '';
before(async () => {
  await new Promise<void>(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
});
after(() => {
  server.close();
  redirected.restore();
});

const clearSources = () => fetch(`${base}/api/status/clear-cache`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cache: 'sources' }) });

test('POST /api/status/clear-cache clears dead-only Source memory in memory and on disk', async () => {
  const source = {
    nzbUrl: 'http://indexer.example/getnzb/dead-1.nzb',
    title: 'Dead.Movie.2026.1080p.WEB-DL-GRP',
    indexerName: 'FakeIndexer',
  };

  await captureLogs(async () => {
    clearReadyCache();
    forgetDeadSources();
    remember({ source, dead: new Error('Health check: missing articles'), everyEpisode: true });
  });

  assert.ok(recall(source).dead, 'dead mark is recalled before clear-cache');
  const deadFile = path.join(redirected.tmpDir, 'dead-nzbs.json');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(deadFile, 'utf8'))).length, 1, 'dead mark is written to disk');

  type Said = { cleared: { sources: { dead: number } }; message: string };
  let body!: Said;
  let status = 0;
  await captureLogs(async () => {
    const res = await clearSources();
    status = res.status;
    body = await res.json() as typeof body;
  });

  assert.equal(status, 200);
  assert.equal(body.cleared.sources.dead, 1, 'reports the 1 cleared dead Source');
  assert.match(body.message, /^Cleared 1 dead Source\.$/);
  assert.equal(recall(source).dead, undefined, 'dead mark is gone from memory');
  assert.deepEqual(JSON.parse(fs.readFileSync(deadFile, 'utf8')), {}, 'dead-nzbs.json on disk is emptied');

  let second!: Said;
  await captureLogs(async () => {
    const res = await clearSources();
    second = await res.json() as typeof second;
  });
  assert.equal(second.cleared.sources.dead, 0);
  assert.equal(second.message, 'It was already empty.');
});
