// Static-file Cache-Control headers: .html and sw.js are never cached; removed PWA paths
// (registerSW.js, manifest.webmanifest) and hashed assets receive no special no-cache override.
// Run: node --import tsx --test --test-force-exit tests/unit/static-cache-headers.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type net from 'node:net';
import express from 'express';
import { setStaticHeaders } from '../../src/securityHeaders.ts';

const NO_CACHE = 'no-cache, no-store, must-revalidate';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-static-headers-'));
fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>test</title>');
fs.writeFileSync(path.join(dir, 'sw.js'), '// unregister');
fs.writeFileSync(path.join(dir, 'registerSW.js'), '// removed pwa helper');
fs.writeFileSync(path.join(dir, 'manifest.webmanifest'), '{}');
fs.writeFileSync(path.join(dir, 'assets', 'index-abc123.js'), 'console.log(1);');
fs.writeFileSync(path.join(dir, 'icon-512.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

const app = express();
const staticMiddleware = express.static(dir, { setHeaders: setStaticHeaders });
app.use(staticMiddleware);
app.use('/stremio', staticMiddleware);

const server = app.listen(0, '127.0.0.1');
let base = '';
before(async () => {
  await new Promise<void>(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
});
after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const prefix of ['', '/stremio']) {
  test(`${prefix || '/'} serves .html and sw.js with Cache-Control: ${NO_CACHE}`, async () => {
    for (const file of ['/index.html', '/sw.js']) {
      const res = await fetch(`${base}${prefix}${file}`);
      await res.arrayBuffer();
      assert.equal(res.status, 200, file);
      assert.equal(res.headers.get('cache-control'), NO_CACHE, file);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', file);
    }
  });
}

test('removed PWA files (registerSW.js, manifest.webmanifest) and hashed assets do not get no-cache', async () => {
  for (const file of ['/registerSW.js', '/manifest.webmanifest', '/assets/index-abc123.js']) {
    const res = await fetch(`${base}${file}`);
    await res.arrayBuffer();
    assert.equal(res.status, 200, file);
    assert.notEqual(res.headers.get('cache-control'), NO_CACHE, file);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', file);
  }
});

test('icon-512.png keeps Access-Control-Allow-Origin: * and index.html keeps page security headers', async () => {
  const icon = await fetch(`${base}/icon-512.png`);
  await icon.arrayBuffer();
  assert.equal(icon.headers.get('access-control-allow-origin'), '*');

  const html = await fetch(`${base}/index.html`);
  await html.arrayBuffer();
  assert.equal(html.headers.get('x-frame-options'), 'DENY');
  assert.match(html.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
});
