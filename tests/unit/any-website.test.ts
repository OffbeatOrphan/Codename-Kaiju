// The add-on's routes answer every website (`anyWebsite`, src/anyWebsite.ts), with the very headers the `cors` package's
// defaults gave them: a Player's page can be anywhere. What the running server answers is asked in
// tests/integration/settings-address.mjs; the logo's header is setStaticHeaders' (static-cache-headers.test.ts).
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/any-website.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { anyWebsite } from '../../src/anyWebsite.ts';
import { addonRouter } from '../../src/addon/addonRouter.ts';

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

/** The add-on's routes behind `anyWebsite`, as server.ts mounts them; `reached` counts the requests past it. */
async function withApp(run: (ask: (method: string, path: string, headers?: Record<string, string>) => Promise<Answer>, reached: () => number) => Promise<void>) {
  let reached = 0;
  const count = (_req: express.Request, _res: express.Response, next: express.NextFunction) => { reached++; next(); };
  const app = express();
  app.use('/stremio/:manifestKey', anyWebsite, count, addonRouter({ manifest: () => ({ id: 'a.b' }), streams: async () => ({ streams: [] }) }));
  app.get('/health', (_req, res) => { res.json({ status: 'ok' }); });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  const ask = (method: string, path: string, headers: Record<string, string> = {}) => new Promise<Answer>((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, path, method, agent: false, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    }).on('error', reject).end();
  });
  try { await run(ask, () => reached); } finally { await new Promise((resolve) => { server.close(resolve); }); }
}

/** The answer's headers, without the ones every answer has. */
const own = (h: http.IncomingHttpHeaders) => Object.fromEntries(Object.entries(h).filter(([k]) => !['date', 'connection', 'keep-alive', 'transfer-encoding', 'x-powered-by'].includes(k)));

test('a request from any website is answered with Access-Control-Allow-Origin: * and goes on', async () => {
  await withApp(async (ask, reached) => {
    for (const [path, size] of [['/stremio/key/manifest.json', '12'], ['/stremio/key/stream/movie/tt1.json', '14']]) {
      const r = await ask('GET', path, { Origin: 'https://web.example' });
      assert.equal(r.status, 200, path);
      assert.deepEqual(own(r.headers), {
        'access-control-allow-origin': '*', 'content-type': 'application/json; charset=utf-8', 'content-length': size,
      }, path);
    }
    assert.equal(reached(), 2);
  });
});

test('a preflight is answered at once: 204, every method, the asked headers back, nothing in the body', async () => {
  await withApp(async (ask, reached) => {
    const r = await ask('OPTIONS', '/stremio/key/stream/movie/tt1.json', {
      Origin: 'https://web.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range,x-asked',
    });
    assert.equal(r.status, 204);
    assert.equal(r.body, '');
    assert.deepEqual(own(r.headers), {
      'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
      'access-control-allow-headers': 'range,x-asked', vary: 'Access-Control-Request-Headers', 'content-length': '0',
    });
    const bare = await ask('OPTIONS', '/stremio/key/manifest.json');
    assert.equal(bare.status, 204);
    assert.deepEqual(own(bare.headers), {
      'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,HEAD,PUT,PATCH,POST,DELETE',
      vary: 'Access-Control-Request-Headers', 'content-length': '0',
    }, 'no headers asked, none allowed');
    assert.equal(reached(), 0, 'a preflight goes no further');
  });
});

test('a route without it answers no website', async () => {
  await withApp(async (ask) => {
    const r = await ask('GET', '/health', { Origin: 'https://web.example' });
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  });
});
