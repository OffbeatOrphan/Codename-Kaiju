// Saving the Usenet provider without a password keeps the saved password only when the address and TLS setting
// match what the password was saved for; toggling useTLS must ask for the password again.
// Run: node --import tsx --test tests/unit/usenet-provider-password.test.ts
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createUsenetProviderRoutes } from '../../src/routes/usenetProvider.ts';
import type { UsenetProvider } from '../../src/types.ts';
import type { UsenetLogin } from '../../src/health/usenetLoginTest.ts';

let providers: UsenetProvider[] = [];
let loginsTested: UsenetLogin[] = [];
let updates: Array<{ id: string; fields: Partial<UsenetProvider> }> = [];
let savedHooks = 0;
let verifyTls = true;

const app = express();
app.use(express.json());
app.use('/api/usenet', createUsenetProviderRoutes({
  getProviders: () => providers,
  addProvider: () => { throw new Error('unused'); },
  updateProvider: (id, fields) => {
    updates.push({ id, fields });
    const existing = providers.find(p => p.id === id)!;
    const updated = { ...existing, ...fields, id };
    providers = providers.map(p => (p.id === id ? updated : p));
    return updated;
  },
  testLogin: async (login) => {
    loginsTested.push(login);
    return { ok: true, message: 'Connected' };
  },
  onProviderSaved: async () => {
    savedHooks += 1;
    return '';
  },
  getVerifyTlsCertificates: () => verifyTls,
  setVerifyTlsCertificates: (on) => { verifyTls = on; },
  altmount: () => { throw new Error('unused'); },
}));

const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const baseProvider = (useTLS: boolean): UsenetProvider => ({
  id: 'p1',
  name: 'news.example.invalid',
  host: 'news.example.invalid',
  port: 563,
  useTLS,
  username: 'alice',
  password: 'saved-secret-password',
  enabled: true,
  type: 'pool',
  connections: 20,
});

async function postProvider(body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/usenet/provider`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; message: string } };
}

afterEach(() => {
  providers = [];
  loginsTested = [];
  updates = [];
  savedHooks = 0;
  verifyTls = true;
});

after(() => {
  server.close();
});

test('refuses without testing or saving when useTLS changes from true to false without a password', async () => {
  providers = [baseProvider(true)];
  const { status, body } = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: false,
    username: 'alice',
    connections: 20,
  });

  assert.equal(status, 400);
  assert.equal(body.ok, false);
  assert.match(body.message, /Enter the password/);
  assert.equal(loginsTested.length, 0);
  assert.equal(updates.length, 0);
  assert.equal(savedHooks, 0);
});

test('refuses without testing or saving when useTLS changes from false to true without a password', async () => {
  providers = [baseProvider(false)];
  const { status, body } = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: true,
    username: 'alice',
    connections: 20,
  });

  assert.equal(status, 400);
  assert.equal(body.ok, false);
  assert.match(body.message, /Enter the password/);
  assert.equal(loginsTested.length, 0);
  assert.equal(updates.length, 0);
  assert.equal(savedHooks, 0);
});

test('treats omitted useTLS as true (matching schema/view normalization) for password reuse', async () => {
  const legacy = { ...baseProvider(true) } as Partial<UsenetProvider>;
  delete legacy.useTLS;
  providers = [legacy as UsenetProvider];

  // Omitted -> false must refuse
  const off = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: false,
    username: 'alice',
    connections: 20,
  });
  assert.equal(off.status, 400);
  assert.match(off.body.message, /Enter the password/);
  assert.equal(loginsTested.length, 0);

  // Omitted -> true (or omitted in body) reuses saved password
  const on = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    username: 'alice',
    connections: 25,
  });
  assert.equal(on.status, 200);
  assert.equal(on.body.ok, true);
  assert.equal(loginsTested.length, 1);
  assert.equal(loginsTested[0].useTLS, true);
  assert.equal(loginsTested[0].password, 'saved-secret-password');
  assert.equal(updates[0].fields.connections, 25);
});

test('keeps the saved password when useTLS stays unchanged, and saves when a password is provided on toggle', async () => {
  providers = [baseProvider(false)];

  const kept = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: false,
    username: 'alice',
    connections: 15,
  });
  assert.equal(kept.status, 200);
  assert.equal(loginsTested[0].useTLS, false);
  assert.equal(loginsTested[0].password, 'saved-secret-password');

  const toggledWithPassword = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: true,
    username: 'alice',
    password: 'new-password',
    connections: 15,
  });
  assert.equal(toggledWithPassword.status, 200);
  assert.equal(loginsTested[1].useTLS, true);
  assert.equal(loginsTested[1].password, 'new-password');
  assert.equal(updates[1].fields.password, 'new-password');
});

test('refuses without testing or saving when downgrading verifyTlsCertificates from true to false without a password', async () => {
  providers = [baseProvider(true)];
  verifyTls = true;

  const refused = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: true,
    username: 'alice',
    connections: 20,
    verifyTlsCertificates: false,
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.ok, false);
  assert.match(refused.body.message, /Enter the password/);
  assert.equal(loginsTested.length, 0, 'never transmits saved password over unverified TLS');
  assert.equal(updates.length, 0);
  assert.equal(verifyTls, true);

  // Providing the password explicitly succeeds and persists verifyTlsCertificates=false
  const allowed = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: true,
    username: 'alice',
    password: 'explicit-password',
    connections: 20,
    verifyTlsCertificates: false,
  });
  assert.equal(allowed.status, 200);
  assert.equal(verifyTls, false);

  // Keeping verifyTlsCertificates=false (already false) or upgrading false -> true reuses saved password
  const keptUnverified = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: true,
    username: 'alice',
    connections: 25,
    verifyTlsCertificates: false,
  });
  assert.equal(keptUnverified.status, 200);
  assert.equal(loginsTested.at(-1)?.password, 'explicit-password');

  const upgradedToVerified = await postProvider({
    host: 'news.example.invalid',
    port: 563,
    useTLS: true,
    username: 'alice',
    connections: 25,
    verifyTlsCertificates: true,
  });
  assert.equal(upgradedToVerified.status, 200);
  assert.equal(verifyTls, true);
  assert.equal(loginsTested.at(-1)?.password, 'explicit-password');
});
