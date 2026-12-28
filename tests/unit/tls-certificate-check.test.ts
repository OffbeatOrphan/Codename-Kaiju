// TLS certificate checks are on by default. A provider with an invalid (here self-signed) certificate is rejected with a
// clear error, and nothing is saved, unless "Verify TLS certificates" is turned off. The Yamata Reactor makes the login: its
// own check of the certificate is tested with the real program in safeguard-3-tls-decouple.test.ts.
// Run: npm run test:unit
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createKaijuBackend, setKaijuBackendForTests } from '../../src/backends/index.ts';
import { testProviderLogin } from '../../src/setup/providerLogin.ts';
import { createUsenetProviderRoutes } from '../../src/routes/usenetProvider.ts';
import { standInReactor } from './stand-in-reactor.ts';

const provider = { host: '127.0.0.1', port: 563, useTLS: true, username: 'u', password: 'p' };
let verify = true;
const reactor = await standInReactor();
const backend = createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [], getVerifyTls: () => verify });
setKaijuBackendForTests(backend);

// --- The Usenet page's "Save and test" route, mounted on a throwaway app; `saved` is what it saved ---
let saved: string[] = [];
const app = express();
app.use(express.json());
app.use('/api/usenet', createUsenetProviderRoutes({
  getProviders: () => [],
  addProvider: p => { saved.push(p.host); return { ...p, id: 'added' }; },
  updateProvider: () => { throw new Error('unused'); },
  testLogin: testProviderLogin,
  onProviderSaved: async () => '',
  getVerifyTlsCertificates: () => verify,
  setVerifyTlsCertificates: () => { throw new Error('unused'); },
  reactorState: () => { throw new Error('unused'); },
}));
const web = app.listen(0, '127.0.0.1');
await new Promise(resolve => web.once('listening', resolve));
const webPort = (web.address() as AddressInfo).port;

async function saveAndTest(): Promise<{ status: number; body: { ok: boolean; message: string } }> {
  const res = await fetch(`http://127.0.0.1:${webPort}/api/usenet/provider`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...provider, connections: 20 }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; message: string } };
}

afterEach(() => { verify = true; saved = []; reactor.login.asked.length = 0; });
after(async () => { setKaijuBackendForTests(null); await backend.stop(); reactor.close(); web.close(); });

test('Save and test reports the certificate failure when checking is on, and saves nothing', async () => {
  reactor.login.answer = { ok: false, code: 0, message: 'TLS handshake failed: invalid peer certificate: self-signed' };
  const { status, body } = await saveAndTest();
  assert.equal(reactor.login.asked[0].verifyTls, true);
  assert.equal(status, 422);
  assert.equal(body.ok, false);
  assert.match(body.message, /certificate: self-signed/);
  assert.match(body.message, /Check the server address, port and TLS/);
  assert.deepEqual(saved, []);
});

test('Save and test asks for no certificate check when checking is off, and saves', async () => {
  verify = false;
  reactor.login.answer = { ok: true };
  const { status, body } = await saveAndTest();
  assert.equal(reactor.login.asked[0].verifyTls, false);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(saved, ['127.0.0.1']);
});

test('a Backend that has no login test says so instead of passing the login', async () => {
  const { loginTest: _, ...without } = backend;
  setKaijuBackendForTests(without as unknown as typeof backend);
  try {
    const { status, body } = await saveAndTest();
    assert.equal(status, 422);
    assert.match(body.message, /couldn't test the login: the Yamata Reactor has no login test/);
    assert.deepEqual(saved, []);
  } finally {
    setKaijuBackendForTests(backend);
  }
});
