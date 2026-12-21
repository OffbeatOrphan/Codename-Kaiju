// Addresses are read as addresses (051-02): which Host the settings' gate (settingsOnly, in front of every /api route)
// knows by its form alone. The gate in the running server is checked in tests/integration/settings-address.mjs.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { settingsOnly } from '../../src/setup/settingsAddress.ts';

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
