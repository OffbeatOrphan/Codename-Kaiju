// AltMount cancel and queue lookup edge cases (S11): no 10-attempt retry loop on 401/403,
// and non-JSON / error queue responses return [] cleanly without throwing SyntaxError.
// Run: node --import tsx --test tests/unit/altmount-cancel.test.ts
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAltmountBackend } from '../../src/backends/altmount.ts';
import { configData } from '../../src/config/index.ts';

let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => {
  res.writeHead(404);
  res.end();
};
const requests: Array<{ method: string; path: string }> = [];

const server = http.createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  requests.push({ method: req.method ?? 'GET', path });
  handler(req, res);
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const savedBuiltIn = configData.altmountBuiltIn;
afterEach(() => {
  requests.length = 0;
  configData.altmountBuiltIn = savedBuiltIn;
});
after(() => {
  configData.altmountBuiltIn = savedBuiltIn;
  server.closeAllConnections();
  server.close();
});

test('cancel stops immediately on 401 without a 10-attempt DELETE retry loop', async () => {
  configData.altmountBuiltIn = undefined; // external AltMount: no built-in login
  handler = (_req, res) => {
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('Unauthorized');
  };
  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'k' });
  const started = Date.now();
  await backend.cancel('42');
  const elapsed = Date.now() - started;

  assert.deepEqual(requests, [{ method: 'POST', path: '/api/queue/42/cancel' }]);
  assert.ok(elapsed < 1000, `expected fast exit on 401, took ${elapsed}ms`);
});

test('cancel stops on the first 403 from DELETE without retrying 10 times', async () => {
  configData.altmountBuiltIn = { username: 'codename-kaiju', password: 'pw' };
  handler = (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'POST' && path === '/api/auth/login') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'JWT=tok; Path=/; HttpOnly' });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    if (req.method === 'POST' && path === '/api/queue/77/cancel') {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
  };
  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'k' });
  const started = Date.now();
  await backend.cancel('77');
  const elapsed = Date.now() - started;

  assert.deepEqual(requests, [
    { method: 'POST', path: '/api/auth/login' },
    { method: 'POST', path: '/api/queue/77/cancel' },
    { method: 'DELETE', path: '/api/queue/77' },
  ]);
  assert.ok(elapsed < 1000, `expected fast exit on 403 DELETE, took ${elapsed}ms`);
});

for (const [label, status, logins] of [['fails once', 503, 2], ['rejects the login', 401, 1]] as const) {
  test(`a cancel whose login ${label} ${logins === 2 ? 'logs in once more and takes the job out' : 'does not send it again'}`, async () => {
    configData.altmountBuiltIn = { username: 'codename-kaiju', password: 'pw' };
    let asked = 0;
    handler = (req, res) => {
      if (req.url === '/api/auth/login') {
        if (++asked === 1) res.writeHead(status); else res.writeHead(200, { 'Set-Cookie': 'JWT=tok; Path=/; HttpOnly' });
        return res.end('{}');
      }
      res.writeHead(req.headers.cookie === 'JWT=tok' ? 200 : 401);
      res.end('{}');
    };
    await createAltmountBackend({ url: baseUrl, apiKey: 'k' }).cancel('78');
    assert.equal(asked, logins);
    assert.equal(requests.some(r => r.method === 'DELETE'), logins === 2);
  });
}

for (const [label, status, body] of [
  ['401 plain text', 401, 'Unauthorized'],
  ['500 HTML error page', 500, '<html><body>Internal Server Error</body></html>'],
  ['200 malformed JSON', 200, '{not valid json'],
] as const) {
  test(`cancel by nameTag handles ${label} from /api/queue without throwing`, async () => {
    configData.altmountBuiltIn = undefined;
    handler = (_req, res) => {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(body);
    };
    const backend = createAltmountBackend({ url: baseUrl, apiKey: 'k' });
    await assert.doesNotReject(() => backend.cancel('kj-deadbeef'));
    assert.deepEqual(requests, [{ method: 'GET', path: '/api/queue' }]);
  });
}
