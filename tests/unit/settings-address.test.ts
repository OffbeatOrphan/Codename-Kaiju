// Addresses are read as addresses (051-02): which Host the settings' gate (settingsOnly, in front of every /api route)
// knows by its form alone. The gate in the running server is checked in tests/integration/settings-address.mjs.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { isSettingsPage, refuseUnknownPage, settingsOnly, settingsPageOnly } from '../../src/setup/settingsAddress.ts';
import { pageHeaders, setStaticHeaders } from '../../src/securityHeaders.ts';

/** The gate's answer to one request for each Host, sent exactly as written. */
async function answersFor(hosts: string[]): Promise<Record<string, number>> {
  const app = express();
  app.use('/api', settingsOnly({ known: () => [], helperAddress: () => undefined, port: 1337 }), (_req, res) => { res.json({ ok: true }); });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  const answers: Record<string, number> = {};
  try {
    for (const host of hosts) {
      answers[host] = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/api/auth/status', agent: false, headers: { Host: host } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        }).on('error', reject);
      });
    }
  } finally {
    await new Promise((resolve) => { server.close(resolve); });
  }
  return answers;
}

test('the settings open at an IP address and at localhost', async () => {
  assert.deepEqual(await answersFor(['127.0.0.0', '127.0.0.1:1337', '127.255.255.255', '126.255.255.255', '128.0.0.0', '[::1]:1337', '[::ffff:127.0.0.1]:1337', 'localhost:1337', 'kaiju.localhost']), {
    '127.0.0.0': 200, '127.0.0.1:1337': 200, '127.255.255.255': 200, '126.255.255.255': 200, '128.0.0.0': 200, '[::1]:1337': 200, '[::ffff:127.0.0.1]:1337': 200, 'localhost:1337': 200, 'kaiju.localhost': 200,
  });
});

test('a name that begins with digits is a name, and a malformed address is none: neither is known by its form', async () => {
  assert.deepEqual(await answersFor(['127.example.com', '127.example.com:1337', '127.0.0.1.example.com', '127.0.0.256', '10.example.com']), {
    '127.example.com': 403, '127.example.com:1337': 403, '127.0.0.1.example.com': 403, '127.0.0.256': 403, '10.example.com': 403,
  });
});

test('settingsPageOnly and express.static refuse odd spellings of the page address at an unknown Host with security headers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaiju-page-addr-'));
  const indexFile = path.join(tmpDir, 'index.html');
  fs.writeFileSync(indexFile, '<!doctype html><div id="root"></div>');
  fs.writeFileSync(path.join(tmpDir, 'favicon.ico'), 'ico');

  const app = express();
  const deps = { known: () => [], helperAddress: () => undefined, port: 1337 };
  app.use((req, res, next) => { if (isSettingsPage(req.path)) pageHeaders(res); next(); });
  app.use(settingsPageOnly(deps, indexFile));
  const staticMiddleware = express.static(tmpDir, { setHeaders: setStaticHeaders });
  app.use(staticMiddleware);
  app.use('/stremio', staticMiddleware);
  app.get('*', (_req, res, next) => { pageHeaders(res); next(); }, refuseUnknownPage(deps, indexFile), (_req, res) => {
    res.sendFile(indexFile);
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  const ask = (reqPath: string, host: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: reqPath, agent: false, headers: { Host: host } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    }).on('error', reject);
  });
  try {
    const pagePaths = [
      '/', '//', '///', '//account', '/index.html', '//index.html', '/%69ndex.html', '/%49NDEX.HTML',
      '/./index.html', '/assets/../index.html', '/stremio/', '/stremio//', '/stremio//index.html',
      '/stremio/%69ndex.html', '/stremio/./index.html', '/Stremio//', '//stremio//', '//unknown-route',
    ];
    for (const p of pagePaths) {
      const refused = await ask(p, 'unknown.example:1337');
      assert.equal(refused.status, 403, `${p}: got ${refused.status}`);
      assert.ok(!refused.body.includes('id="root"'), p);
      assert.ok(refused.body.includes('<strong>unknown.example:1337</strong>'), p);
      assert.match(String(refused.headers['content-security-policy'] ?? ''), /frame-ancestors 'none'/, p);
      assert.equal(refused.headers['x-frame-options'], 'DENY', p);
    }
    for (const p of ['/', '//', '/stremio/', '/stremio//', '/%69ndex.html', '/stremio/%69ndex.html', '//unknown-route']) {
      const allowed = await ask(p, `127.0.0.1:${port}`);
      assert.equal(allowed.status, 200, `${p}: got ${allowed.status}`);
      assert.ok(allowed.body.includes('id="root"'), p);
    }
    // Non-page static asset stays served even at an unknown Host (the refusal page links /favicon.ico).
    const icon = await ask('/favicon.ico', 'unknown.example:1337');
    assert.equal(icon.status, 200);
  } finally {
    await new Promise((resolve) => { server.close(resolve); });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
