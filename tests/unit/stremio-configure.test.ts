// Stremio's Configure button opens `/:manifestKey/configure` or `/stremio/:manifestKey/configure`.
// A valid install key redirects cleanly to `/` without leaking the key in headers, body, or Referer;
// an invalid key is rejected with 404.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/stremio-configure.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createStremioMetaRoutes } from '../../src/addon/stremioRoutes.ts';

const VALID_KEY = '11111111-2222-4333-8444-555555555555';
const INVALID_KEY = '00000000-0000-4000-8000-000000000000';

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  const anyWebsite: express.RequestHandler = (_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    next();
  };
  const gate: express.RequestHandler = (req, res, next) => {
    if (req.params.manifestKey !== VALID_KEY) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    next();
  };
  const routes = createStremioMetaRoutes({
    manifest: { id: 'com.codenamekaiju.addon', name: 'Codename: Kaiju' },
    resolveBaseUrl: () => 'http://127.0.0.1:1337',
    getContext: () => ({ manifestKey: VALID_KEY, baseUrl: 'http://127.0.0.1:1337' }),
    profileNameOf: () => undefined,
  });
  app.use('/stremio/:manifestKey', anyWebsite, gate, routes);
  app.use('/:manifestKey', anyWebsite, gate, routes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

for (const path of [`/stremio/${VALID_KEY}/configure`, `/${VALID_KEY}/configure`, `/stremio/${VALID_KEY}/configure/`]) {
  test(`GET ${path} redirects to settings root without leaking manifest key`, async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' });
      const body = await res.text();
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), '/');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(res.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      assert.ok(!body.includes(VALID_KEY), 'response body must not echo manifest key');
      assert.ok(!(res.headers.get('location') ?? '').includes(VALID_KEY), 'Location header must not echo manifest key');
    });
  });
}

for (const path of [`/stremio/${INVALID_KEY}/configure`, `/${INVALID_KEY}/configure`]) {
  test(`GET ${path} with invalid manifest key returns 404 without redirecting`, async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' });
      const json = await res.json();
      assert.equal(res.status, 404);
      assert.deepEqual(json, { error: 'Not found' });
      assert.equal(res.headers.get('location'), null);
    });
  });
}
