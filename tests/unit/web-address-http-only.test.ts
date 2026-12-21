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

// Every place an address is fetched: a hop of a redirect, with a proxy and without, the settings' save, the routes.
import http from 'node:http';
import net from 'node:net';
import express from 'express';
import { after, before } from 'node:test';
import { configData } from '../../src/config/index.ts';
import { clearProxyCache, proxyFetch } from '../../src/proxy.ts';
import { updateSettings } from '../../src/config/index.ts';
import { createIndexerRoutes } from '../../src/routes/indexers.ts';
import { createIndexerTableRoutes } from '../../src/routes/indexerTable.ts';
import { typedAddress } from '../../src/setup/installAddress.ts';
import { captureLogs } from './capture-logs.ts';

const savedMode = configData.proxyMode, savedUrl = configData.proxyUrl, savedIndexers = configData.proxyIndexers;
const origin = http.createServer((req, res) => {
  const where = (req.url ?? '').slice(1);
  if (where === 'plain') { res.writeHead(200); res.end('plain answer'); return; }
  res.writeHead(302, { Location: decodeURIComponent(where) }); res.end();
});
const proxy = http.createServer((_q, res) => { res.writeHead(405); res.end(); });
proxy.on('connect', (_req, socket) => {
  const upstream = net.connect((origin.address() as net.AddressInfo).port, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.pipe(socket); socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
});
before(async () => {
  await new Promise<void>(r => origin.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>(r => proxy.listen(0, '127.0.0.1', () => r()));
});
after(() => {
  origin.close(); proxy.close(); proxy.closeAllConnections?.();
  configData.proxyMode = savedMode; configData.proxyUrl = savedUrl; configData.proxyIndexers = savedIndexers;
  clearProxyCache();
});

const NOT_WEB = ['file:///etc/hosts', 'ftp://127.0.0.1/x', 'data:text/plain,hello'];

for (const address of NOT_WEB) {
  test(`a fetch is refused for ${address.split(':')[0]}: addresses`, async () => {
    await assert.rejects(() => proxyFetch(address), /http or https/);
  });
  test(`a redirect to ${address.split(':')[0]}: is not followed, without a proxy`, async () => {
    configData.proxyMode = 'disabled';
    const base = `http://127.0.0.1:${(origin.address() as net.AddressInfo).port}`;
    await assert.rejects(() => proxyFetch(`${base}/${encodeURIComponent(address)}`), /http or https/);
  });
  test(`a redirect to ${address.split(':')[0]}: is not followed, through a proxy`, async () => {
    configData.proxyMode = 'http';
    configData.proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
    configData.proxyIndexers = undefined;
    clearProxyCache();
    const base = `http://indexer.test:${(origin.address() as net.AddressInfo).port}`;
    await assert.rejects(() => captureLogs(() => proxyFetch(`${base}/${encodeURIComponent(address)}`, undefined, 'X')), /http or https/);
  });
}

test('an honest redirect to a web address is still followed, with and without a proxy', async () => {
  const port = (origin.address() as net.AddressInfo).port;
  configData.proxyMode = 'disabled';
  let r = await proxyFetch(`http://127.0.0.1:${port}/${encodeURIComponent(`http://127.0.0.1:${port}/plain`)}`);
  assert.equal(await r.text(), 'plain answer');
  configData.proxyMode = 'http';
  clearProxyCache();
  await captureLogs(async () => {
    r = await proxyFetch(`http://indexer.test:${port}/${encodeURIComponent(`http://indexer.test:${port}/plain`)}`, undefined, 'X');
  });
  assert.equal(await r.text(), 'plain answer');
});

for (const field of ['altmountUrl', 'proxyUrl'] as const) {
  test(`the settings save refuses a ${field} that is not a web address`, () => {
    for (const address of NOT_WEB) assert.throws(() => updateSettings({ [field]: address }), /http or https/);
  });
}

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
    fetchIndexerCaps: async () => undefined, proxyFetch: async () => { throw new Error('never asked'); },
  });
  for (const address of NOT_WEB) {
    assert.equal((await asked(indexers, '/add', { name: 'N', url: address, apiKey: 'k' })).status, 400, address);
    assert.equal((await asked(indexers, '/', { name: 'N', url: address, apiKey: 'k' })).status, 400, address);
  }
  assert.equal(added, 0);
});

test('the proxy route and the install address refuse an address that is not a web address', async () => {
  const table = createIndexerTableRoutes({ proxyFetch: async () => { throw new Error('never asked'); } });
  for (const address of NOT_WEB) {
    assert.equal((await asked(table, '/proxy', { address })).status, 400, address);
    assert.ok('error' in typedAddress(address), address);
  }
});
