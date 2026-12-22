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

const app = express();
app.use('/api/status', createStatusRoutes({
  version: '0.6.0-test',
  clearCache: () => ({ searches: 0, sources: clearReadyCache() + forgetDeadSources() }),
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

  let body!: { searches: number; sources: number; message: string };
  let status = 0;
  await captureLogs(async () => {
    const res = await fetch(`${base}/api/status/clear-cache`, { method: 'POST' });
    status = res.status;
    body = await res.json() as typeof body;
  });

  assert.equal(status, 200);
  assert.equal(body.sources, 1, 'reports the 1 cleared dead Source');
  assert.match(body.message, /1 Source\./);
  assert.equal(recall(source).dead, undefined, 'dead mark is gone from memory');
  assert.deepEqual(JSON.parse(fs.readFileSync(deadFile, 'utf8')), {}, 'dead-nzbs.json on disk is emptied');

  let second!: { searches: number; sources: number; message: string };
  await captureLogs(async () => {
    const res = await fetch(`${base}/api/status/clear-cache`, { method: 'POST' });
    second = await res.json() as typeof second;
  });
  assert.equal(second.sources, 0);
  assert.equal(second.message, 'The cache was already empty. Settings stay.');
});
