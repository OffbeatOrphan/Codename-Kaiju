// /health and getDatabaseStatus() must never report animeDbLoaded: true when anime database
// loading failed (all sources failed or 0 entries loaded), and must report animeDbLoaded: true
// when at least one source loaded entries.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/health-anime-status.test.ts
import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import axios from 'axios';
import { initAnimeDatabase, getDatabaseStatus, isDatabaseLoaded } from '../../src/anime/animeDatabase.ts';
import { createHealthHandler } from '../../src/routes/health.ts';
import { captureLogs } from './capture-logs.ts';

type HealthBody = {
  status: string;
  indexers: number;
  animeDbLoaded: boolean;
  animeDbLastRefresh?: string;
  animeDbMappings: number;
  version: string;
};

function stubDiskCacheEmpty(): void {
  const exists = fs.existsSync;
  const write = fs.writeFileSync;
  const mkdir = fs.mkdirSync;
  const isCache = (p: fs.PathLike | fs.PathOrFileDescriptor) => String(p).includes('anime-db');
  mock.method(fs, 'existsSync', (p: fs.PathLike) => (isCache(p) ? false : exists(p)));
  mock.method(fs, 'mkdirSync', (p: fs.PathLike, ...rest: unknown[]) => (isCache(p) ? undefined : (mkdir as (...a: unknown[]) => unknown)(p, ...rest)));
  mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => (isCache(p) ? undefined : (write as (...a: unknown[]) => unknown)(p, ...rest)));
}

async function fetchHealth(): Promise<HealthBody> {
  const app = express();
  app.get('/health', createHealthHandler({
    unreadableStatus: () => undefined,
    indexerCount: () => 2,
    getDatabaseStatus,
    version: '0.6.0',
  }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    return await res.json() as HealthBody;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(() => mock.restoreAll());

test('when all anime database sources fail and no cache exists, /health reports animeDbLoaded: false', async () => {
  stubDiskCacheEmpty();
  mock.method(axios, 'get', async () => {
    throw new Error('network unreachable');
  });

  await captureLogs(() => initAnimeDatabase());

  const status = getDatabaseStatus();
  assert.equal(status.loaded, false);
  assert.equal(status.totalMappings, 0);
  assert.equal(status.failures.length, 6);
  assert.equal(isDatabaseLoaded(), false);

  const health = await fetchHealth();
  assert.equal(health.status, 'ok');
  assert.equal(health.animeDbLoaded, false);
  assert.equal(health.animeDbMappings, 0);
});

test('when anime database sources return 0 entries, /health reports animeDbLoaded: false', async () => {
  stubDiskCacheEmpty();
  mock.method(axios, 'get', async (url: string) => {
    if (url.includes('api.github.com')) return { data: { assets: [] } };
    if (url.includes('anime-list-master.xml')) return { data: '<?xml version="1.0"?><anime-list></anime-list>' };
    return { data: '[]' };
  });

  await captureLogs(() => initAnimeDatabase());

  assert.equal(getDatabaseStatus().loaded, false);
  assert.equal(isDatabaseLoaded(), false);

  const health = await fetchHealth();
  assert.equal(health.animeDbLoaded, false);
  assert.equal(health.animeDbMappings, 0);
});

test('when anime database loads entries successfully, /health reports animeDbLoaded: true', async () => {
  stubDiskCacheEmpty();
  const fribb = [{ anidb_id: 69, mal_id: 21, imdb_id: 'tt0388629', type: 'TV' }];
  mock.method(axios, 'get', async (url: string) => {
    if (url.includes('Fribb/anime-lists')) return { data: JSON.stringify(fribb) };
    throw new Error('secondary source unavailable');
  });

  await captureLogs(() => initAnimeDatabase());

  const status = getDatabaseStatus();
  assert.equal(status.loaded, true);
  assert.equal(status.totalMappings, 1);
  assert.equal(status.sources.fribb, true);
  assert.ok(status.lastRefresh, 'lastRefresh is recorded on successful load');
  assert.equal(isDatabaseLoaded(), true);

  const health = await fetchHealth();
  assert.equal(health.animeDbLoaded, true);
  assert.equal(health.animeDbMappings, 1);
  assert.equal(health.animeDbLastRefresh, status.lastRefresh);
});
