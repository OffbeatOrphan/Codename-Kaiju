// The install links' routes as server.ts mounts them (`mountPlayerLinks`), behind the settings' /api routes (which
// end in a 404 of their own) and ahead of the settings app's page: the key is checked first, and only a Player's own
// answers under a right key (the manifest, a stream list, a play, each by GET, HEAD or a preflight) and the logo are
// for any website (`Access-Control-Allow-Origin: *`); Configure, a wrong key, another method and a path no route
// answers are for none. What the running server answers is asked in tests/integration/settings-address.mjs.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/player-links.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { mountPlayerLinks } from '../../src/addon/stremioRoutes.ts';
import { setStaticHeaders } from '../../src/securityHeaders.ts';
import { answerRouteErrors } from '../../src/routeErrors.ts';
import { captureLogs } from './capture-logs.ts';

const KEY = '11111111-2222-4333-8444-555555555555';
const WRONG = '00000000-0000-4000-8000-000000000000';
const NO_CACHE = 'no-cache, no-store, must-revalidate';
const NOT_FOUND = JSON.stringify({ error: 'Not found' });

interface Answer { status: number; headers: http.IncomingHttpHeaders; text: string }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-player-links-'));
fs.writeFileSync(path.join(dir, 'icon-512.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
let server: http.Server;
let port = 0;
let played = 0;

before(async () => {
  const app = express();
  const staticMiddleware = express.static(dir, { setHeaders: setStaticHeaders });
  app.use(staticMiddleware);
  app.use('/stremio', staticMiddleware);
  const play = express.Router({ mergeParams: true });
  play.get('/stream/:filename?', (_req, res) => { played++; res.json({ play: true }); });
  play.get('/v', (_req, res) => { played++; res.json({ video: true }); });
  mountPlayerLinks(app, {
    meta: {
      manifest: { id: 'com.codenamekaiju.addon', name: 'Codename: Kaiju' },
      resolveBaseUrl: () => 'http://127.0.0.1:1337',
      getContext: () => ({ manifestKey: KEY, baseUrl: 'http://127.0.0.1:1337' }),
      profileNameOf: () => undefined,
    },
    addon: { manifest: () => ({ id: 'com.codenamekaiju.addon' }), streams: async () => ({ streams: [] }) },
    playRoutes: play,
    validateManifestKey: (req, res, next) => {
      if (req.params.manifestKey !== KEY) { res.status(404).json({ error: 'Not found' }); return; }
      next();
    },
    rememberPlayerAddressOf: (_req, _res, next) => { next(); },
    contextMiddleware: () => (_req, _res, next) => { next(); },
  });
  app.get('*', (_req, res) => { res.setHeader('Cache-Control', NO_CACHE); res.type('html').send('<!doctype html><title>settings</title>'); });
  answerRouteErrors(app);
  server = http.createServer(app);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  fs.rmSync(dir, { recursive: true, force: true });
});

function ask(method: string, url: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, path: url, method, agent: false, headers: { Origin: 'https://web.example', ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    }).on('error', reject).end();
  });
}

const preflight = { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range' };
const links = (key: string) => [`/stremio/${key}`, `/${key}`];

test('a Player\'s own answers under a right key are for any website: the manifest, a stream list, a play and the logo', async () => {
  for (const link of links(KEY)) {
    for (const [method, url] of [
      ['GET', `${link}/manifest.json`], ['HEAD', `${link}/manifest.json`],
      ['GET', `${link}/stream/movie/tt1.json`], ['GET', `${link}/stream/series/tt1%3A1%3A2.json`], ['GET', `${link}/stream/movie/tt1/quality=4k.json`],
      ['GET', `${link}/play/stream/pulse`], ['GET', `${link}/play/stream`], ['GET', `${link}/play/v`], ['HEAD', `${link}/play/v`],
    ]) {
      const r = await ask(method, url);
      assert.deepEqual([r.status, r.headers['access-control-allow-origin']], [200, '*'], `${method} ${url}`);
    }
    for (const url of [`${link}/manifest.json`, `${link}/stream/movie/tt1.json`, `${link}/play/v`, `${link}/play/stream/x`]) {
      const r = await ask('OPTIONS', url, preflight);
      assert.deepEqual([r.status, r.headers['access-control-allow-origin'], r.headers['access-control-allow-headers']], [204, '*', 'range'], `OPTIONS ${url}`);
    }
  }
  // A doubled slash after the key reaches the same manifest and list, as Express mounts the link: so does the header.
  for (const url of [`/${KEY}//manifest.json`, `/stremio/${KEY}//manifest.json`, `/${KEY}//stream/movie/tt1.json`]) {
    const r = await ask('GET', url);
    assert.deepEqual([r.status, r.headers['access-control-allow-origin']], [200, '*'], url);
  }
  for (const url of ['/icon-512.png', '/stremio/icon-512.png']) {
    const r = await ask('GET', url);
    assert.deepEqual([r.status, r.headers['access-control-allow-origin']], [200, '*'], url);
  }
});

test('a wrong key is not found and answers no website, on a Player\'s own paths too, and its path is never read', async () => {
  played = 0;
  for (const link of links(WRONG)) {
    for (const [method, url] of [
      ['GET', `${link}/manifest.json`], ['OPTIONS', `${link}/manifest.json`], ['GET', `${link}/stream/movie/tt1.json`],
      ['OPTIONS', `${link}/stream/movie/tt1.json`], ['GET', `${link}/play/v`], ['OPTIONS', `${link}/play/v`],
      ['GET', `${link}/play/stream/x`], ['GET', `${link}/configure`], ['GET', `${link}/stream/movie/%ZZ.json`],
    ]) {
      const r = await ask(method, url, method === 'OPTIONS' ? preflight : {});
      assert.deepEqual([r.status, r.text], [404, NOT_FOUND], `${method} ${url}`);
      assert.equal(r.headers['access-control-allow-origin'], undefined, `${method} ${url}`);
    }
  }
  assert.equal(played, 0);
});

test('Configure answers no website: a right key is sent to the settings', async () => {
  for (const link of links(KEY)) {
    for (const method of ['GET', 'HEAD']) {
      const r = await ask(method, `${link}/configure`);
      assert.equal(r.status, 302, `${method} ${link}/configure`);
      assert.equal(r.headers.location, '/');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      assert.equal(r.headers['cache-control'], NO_CACHE);
      assert.equal(r.headers['access-control-allow-origin'], undefined, `${method} ${link}/configure`);
    }
    const r = await ask('OPTIONS', `${link}/configure`, preflight);
    assert.notEqual(r.status, 204, `OPTIONS ${link}/configure is no preflight answered`);
    assert.equal(r.headers['access-control-allow-origin'], undefined, `OPTIONS ${link}/configure`);
  }
});

test('under a right key, another method or a path no route answers is not found, never the settings app, and answers no website', async () => {
  for (const link of links(KEY)) {
    for (const [method, url] of [
      ['GET', `${link}/unknown-subpath`], ['GET', link], ['GET', `${link}/stream/movie`], ['GET', `${link}/play`],
      ['GET', `${link}/play/unknown`], ['POST', `${link}/play/v`], ['POST', `${link}/manifest.json`], ['POST', `${link}/stream/movie/tt1.json`],
      ['PUT', `${link}/manifest.json`],
    ]) {
      const r = await ask(method, url);
      assert.deepEqual([r.status, r.text], [404, NOT_FOUND], `${method} ${url}`);
      assert.equal(r.headers['access-control-allow-origin'], undefined, `${method} ${url}`);
    }
  }
  const page = await ask('GET', '/');
  assert.deepEqual([page.status, page.headers['access-control-allow-origin']], [200, undefined]);
  assert.match(page.text, /<title>settings<\/title>/);
});

test('a broken % in a right key\'s stream path is refused in words, for no website', async () => {
  let r: Answer | undefined;
  await captureLogs(async () => { r = await ask('GET', `/${KEY}/stream/movie/%ZZ.json`); });
  assert.equal(r!.status, 400);
  assert.equal(r!.headers['access-control-allow-origin'], undefined);
});

test('server.ts ends /api in a 404 after its last /api route, before the install links', () => {
  const lines = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'src', 'server.ts'), 'utf8').split('\n');
  const end = lines.findIndex((l) => /^app\.use\('\/api', \(_req, res\) => \{? ?res\.status\(404\)/.test(l));
  assert.ok(end > 0, 'the /api 404 is in server.ts');
  const apiRoutes = lines.map((l, i) => [l, i] as const).filter(([l]) => /^app\.(use|get|post|put|patch|delete|all)\((?:'\/api|UI_PAGE|OLD_UI)/.test(l));
  assert.deepEqual(apiRoutes.filter(([l, i]) => i > end && l.includes("'/api")).map(([l]) => l), [], 'no /api route after its 404');
  const mount = lines.findIndex((l) => l.startsWith('mountPlayerLinks(app'));
  assert.ok(mount > end, 'the install links come after the /api 404');
});
