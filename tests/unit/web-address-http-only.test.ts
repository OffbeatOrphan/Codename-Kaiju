// A web address the settings make the app fetch is limited to http and https.
// Run: npm run test:unit
import { test } from "node:test";
import assert from 'node:assert/strict';
import { createAltmountBackend } from '../../src/backends/altmount.ts';

const backend = createAltmountBackend({ url: 'http://127.0.0.1:9', apiKey: 'k' });

for (const address of ['ftp://127.0.0.1/x', 'file:///etc/hosts', 'gopher://127.0.0.1', 'javascript:alert(1)']) {
  test(`the AltMount test refuses ${address.split(':')[0]}: addresses`, async () => {
    const s = await backend.status({ altmountUrl: address, altmountApiKey: 'k' });
    assert.equal(s.httpStatus, 400);
    assert.match(s.message, /http or https/);
  });
}

// Every place an address is fetched: a request to an indexer and each redirect it follows, the settings' save, the routes.
import http from 'node:http';
import net from 'node:net';
import express from 'express';
import { after, before } from 'node:test';
import { fetchFromIndexer } from '../../src/indexerFetch.ts';
import { createSettingsRoutes } from '../../src/routes/settings.ts';
import { createIndexerRoutes } from '../../src/routes/indexers.ts';
import { createIndexerTableRoutes } from '../../src/routes/indexerTable.ts';
import { typedAddress } from '../../src/setup/installAddress.ts';
import { captureLogs } from './capture-logs.ts';

const origin = http.createServer((req, res) => {
  const where = (req.url ?? '').slice(1);
  if (where === 'plain') { res.writeHead(200); res.end('plain answer'); return; }
  res.writeHead(302, { Location: decodeURIComponent(where) }); res.end();
});
before(async () => {
  await new Promise<void>(r => origin.listen(0, '127.0.0.1', () => r()));
});
after(() => { origin.close(); });

const NOT_WEB = ['file:///etc/hosts', 'ftp://127.0.0.1/x', 'data:text/plain,hello'];

for (const address of NOT_WEB) {
  test(`a fetch is refused for ${address.split(':')[0]}: addresses`, async () => {
    await assert.rejects(() => fetchFromIndexer(address), /http or https/);
  });
  test(`a redirect to ${address.split(':')[0]}: is not followed`, async () => {
    const base = `http://127.0.0.1:${(origin.address() as net.AddressInfo).port}`;
    await assert.rejects(() => fetchFromIndexer(`${base}/${encodeURIComponent(address)}`), /http or https/);
  });
}

test('an honest redirect to a web address is still followed', async () => {
  const port = (origin.address() as net.AddressInfo).port;
  let r!: Awaited<ReturnType<typeof fetchFromIndexer>>;
  await captureLogs(async () => { r = await fetchFromIndexer(`http://127.0.0.1:${port}/${encodeURIComponent(`http://127.0.0.1:${port}/plain`)}`); });
  assert.equal(await r.text(), 'plain answer');
});

test('the settings route never saves an altmountUrl', async () => {
  let saved: Record<string, unknown> = {};
  const settings = createSettingsRoutes({ config: {} as any, updateSettings: s => { saved = s; } });
  const app = express(); app.use(express.json()); app.use('/api', settings);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try {
    for (const address of NOT_WEB) {
      saved = {};
      const res = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ altmountUrl: address }),
      });
      assert.equal(res.status, 200);
      assert.equal('altmountUrl' in saved, false, address);
    }
  } finally { server.close(); }
});

async function asked(router: express.Router, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const app = express(); app.use(express.json()); app.use('/api/indexers', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/indexers${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally { server.close(); }
}

test('the indexers routes refuse an address that is not a web address', async () => {
  let added = 0;
  const indexers = createIndexerRoutes({
    getIndexers: () => [], addIndexer: (i) => { added++; return { ...i, enabled: true } as any; },
    fetchIndexerCaps: async () => undefined, fetchFromIndexer: async () => { throw new Error('never asked'); },
  });
  for (const address of NOT_WEB) {
    assert.equal((await asked(indexers, '/add', { name: 'N', url: address, apiKey: 'k' })).status, 400, address);
    assert.equal((await asked(indexers, '/', { name: 'N', url: address, apiKey: 'k' })).status, 400, address);
  }
  assert.equal(added, 0);
});

test('the install address refuses an address that is not a web address', () => {
  for (const address of NOT_WEB) assert.ok('error' in typedAddress(address), address);
});

test('the indexer proxy route is gone', async () => {
  const table = createIndexerTableRoutes({ fetchFromIndexer: async () => { throw new Error('never asked'); } });
  const app = express(); app.use(express.json()); app.use('/api/indexers', table);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/indexers/proxy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: 'http://10.0.0.2:8888' }),
    });
    assert.equal(res.status, 404);
  } finally { server.close(); }
});
