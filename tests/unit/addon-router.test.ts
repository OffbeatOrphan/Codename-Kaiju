// The add-on's own routes: the manifest and the stream list, as a Player asks for them, mounted as
// server.ts mounts them. A Player sends an episode's id URL-encoded (`tt1%3A1%3A2`): it is decoded exactly once. The
// real server's answer to it is asked in tests/integration/addon-names.mjs.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/addon-router.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { addonRouter } from '../../src/addon/addonRouter.ts';
import { answerRouteErrors } from '../../src/routeErrors.ts';

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

/** An app with the add-on's routes at both of server.ts's mounts; `asked` is every (type, id) the stream list got. */
async function addonApp(streams: (type: string, id: string) => Promise<{ streams: unknown[] }> = async () => ({ streams: [{ name: 'S' }] })) {
  const asked: [string, string][] = [];
  const router = addonRouter({
    manifest: (req) => ({ id: 'a.b', logo: `http://${req.get('host')}/icon-512.png` }),
    streams: (type, id) => { asked.push([type, id]); return streams(type, id); },
  });
  const app = express();
  app.use('/stremio/:manifestKey', router);
  app.use('/:manifestKey', router);
  app.get('*', (_req, res) => { res.status(299).end('fell through'); });
  answerRouteErrors(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  /** The answer to a request for the path, sent exactly as written. */
  const get = (path: string) => new Promise<Answer>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    }).on('error', reject);
  });
  const close = () => new Promise((resolve) => { server.close(resolve); });
  return { asked, get, close };
}

test('an episode id sent URL-encoded reaches the stream list decoded exactly once, at both mounts', async () => {
  const app = await addonApp();
  try {
    for (const prefix of ['/stremio/key', '/key']) {
      assert.equal((await app.get(`${prefix}/stream/series/tt1%3A1%3A2.json`)).status, 200);
      assert.equal((await app.get(`${prefix}/stream/series/tt1:1:2.json`)).status, 200);
      assert.equal((await app.get(`${prefix}/stream/series/tt1%253A1%253A2.json`)).status, 200);
    }
    assert.deepEqual(app.asked, [
      ['series', 'tt1:1:2'], ['series', 'tt1:1:2'], ['series', 'tt1%3A1%3A2'],
      ['series', 'tt1:1:2'], ['series', 'tt1:1:2'], ['series', 'tt1%3A1%3A2'],
    ], 'decoded once: %253A stays %3A');
  } finally { await app.close(); }
});

test('the stream list is answered as JSON, uncached and untagged, as the old add-on library answered it', async () => {
  const app = await addonApp();
  try {
    const r = await app.get('/stremio/key/stream/movie/tt1.json');
    assert.equal(r.status, 200);
    assert.equal(r.body, JSON.stringify({ streams: [{ name: 'S' }] }));
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(r.headers['cache-control'], undefined);
    assert.equal(r.headers.etag, undefined);
  } finally { await app.close(); }
});

test('a stream request with extra properties is the same list, and another resource is none of the add-on\'s', async () => {
  const app = await addonApp();
  try {
    assert.equal((await app.get('/key/stream/movie/tt1/quality=4k.json')).status, 200);
    assert.deepEqual(app.asked, [['movie', 'tt1']]);
    for (const path of ['/key/meta/movie/tt1.json', '/key/catalog/movie/top.json', '/key/stream/movie/tt1']) {
      assert.equal((await app.get(path)).body, 'fell through', path);
    }
    assert.equal(app.asked.length, 1);
  } finally { await app.close(); }
});

test('a stream list that fails is a 500 in the old library\'s words, and an id that does not decode a 400', async () => {
  const app = await addonApp(async () => { throw new Error('boom'); });
  try {
    const failed = await app.get('/key/stream/movie/tt1.json');
    assert.equal(failed.status, 500);
    assert.equal(failed.body, JSON.stringify({ err: 'handler error' }));
    assert.equal((await app.get('/key/stream/movie/%E0%A4%A.json')).status, 400);
    assert.equal(app.asked.length, 1, 'the id that does not decode never reaches the stream list');
  } finally { await app.close(); }
});

test('the manifest is answered as JSON, built for the request', async () => {
  const app = await addonApp();
  try {
    for (const prefix of ['/stremio/key', '/key']) {
      const r = await app.get(`${prefix}/manifest.json`);
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
      const manifest = JSON.parse(r.body);
      assert.deepEqual(Object.keys(manifest), ['id', 'logo']);
      assert.match(manifest.logo, /^http:\/\/127\.0\.0\.1:\d+\/icon-512\.png$/);
      assert.equal(r.headers.etag, undefined);
    }
  } finally { await app.close(); }
});
