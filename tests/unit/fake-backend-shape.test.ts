// The fake AltMount must answer in the real AltMount's reply layout. Fixtures in
// tests/fixtures/backends/ are replies captured from the real Backends;
// only the layout (fields, nesting, types) is compared, never values.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createFakeAltmount, API_KEY } from '../integration/parity/fake-altmount.mjs';

type Shape = string | Shape[] | { [k: string]: Shape };

/** Layout of a JSON value: object keys (sorted), first array element, primitive type. */
function shapeOf(v: unknown): Shape {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : [];
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, shapeOf((v as Record<string, unknown>)[k])]));
  }
  return v === null ? 'null' : typeof v;
}

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/backends/${name}`, import.meta.url), 'utf8')).reply;

const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener) => {
  const s = http.createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
};
test.after(() => { for (const s of servers) s.close(); });

// Exact layout: a field the fake leaves out (like the queue fields once did) fails too.
test('fake AltMount streams reply has the real v0.4.0 layout', async () => {
  const fake = await createFakeAltmount(listen);
  const nzbUrl: string = fake.addMovie('shape', 'Shape.Test.2026.1080p', Buffer.from('synthetic'));
  const base = new URL(nzbUrl).origin;
  const nzb = await (await fetch(nzbUrl)).text();
  const form = new FormData();
  form.append('file', new Blob([nzb], { type: 'application/x-nzb' }), 'Shape.Test.2026.1080p.nzb');
  form.append('category', 'codename-kaiju');
  const res = await fetch(`${base}/api/nzb/streams`, { method: 'POST', headers: { 'X-Api-Key': API_KEY }, body: form });
  assert.equal(res.status, 200);
  assert.deepEqual(shapeOf(await res.json()), shapeOf(fixture('altmount-v0.4.0-streams.json')));
});

// Captured from a real AltMount for a release name ending in .mkv.
const capture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/backends/${name}`, import.meta.url), 'utf8'));

test('captured AltMount reply for an .mkv-named release: same layout as the existing streams reply, but offers the folder', () => {
  const reply = fixture('altmount-v0.4.0-streams-mkv-name.json');
  assert.deepEqual(shapeOf(reply), shapeOf(fixture('altmount-v0.4.0-streams.json')));
  const offered = new URL(reply.streams[0].url).searchParams.get('path') as string;
  assert.ok(offered.endsWith('.mkv'), 'release name ends in .mkv');
  const folder = capture('altmount-v0.4.0-mkv-name-stream-folder.json');
  const listing = capture('altmount-v0.4.0-mkv-name-webdav-listing.json').reply;
  const file = capture('altmount-v0.4.0-mkv-name-stream-file.json');
  // The offered path is the folder: streaming it is a 400, and the listing shows it as a folder.
  assert.equal(folder.request.query.path, offered);
  assert.equal(folder.reply.status, 400);
  assert.match(folder.reply.body, /cannot stream directory/i);
  assert.equal(listing.status, 207);
  const entry = (href: string) => listing.entries.find((e: { href: string }) => e.href === href);
  assert.equal(entry(`/webdav${offered}/`)?.is_folder, true);
  // The file's own path is the folder path plus the file name, and that one streams.
  const inner = listing.entries.find((e: { is_folder: boolean }) => !e.is_folder);
  assert.equal(file.request.query.path, `${offered}/${inner.name}`);
  assert.equal(file.reply.status, 206);
  assert.match(file.reply.headers['Content-Range'], new RegExp(`/${inner.size}$`));
  for (const f of [reply, folder, file]) assert.doesNotMatch(JSON.stringify(f), /download_key=[0-9a-f]{64}|"download_key":"[0-9a-f]{64}/);
});

// The fake holds to the .mkv-name captures: an upload named like a video file is filed as a folder; the reply offers
// the folder (layout of the captured reply), the folder answers 400, the file inside streams.
test('fake AltMount files an .mkv-named upload as a folder, like the captured real reply', async () => {
  const fake = await createFakeAltmount(listen);
  const title = 'Shape.Mkv.2026.2160p.WEB-DL-GRP.mkv';
  const nzbUrl: string = fake.addMovie('shapemkv', title, Buffer.from('synthetic-media'));
  const base = new URL(nzbUrl).origin;
  const form = new FormData();
  form.append('file', new Blob([await (await fetch(nzbUrl)).text()], { type: 'application/x-nzb' }), `${title}.nzb`);
  form.append('category', 'codename-kaiju');
  const res = await fetch(`${base}/api/nzb/streams`, { method: 'POST', headers: { 'X-Api-Key': API_KEY }, body: form });
  assert.equal(res.status, 200);
  const reply = (await res.json()) as { streams: { url: string }[] };
  assert.deepEqual(shapeOf(reply), shapeOf(fixture('altmount-v0.4.0-streams-mkv-name.json')));
  const offeredUrl = new URL(reply.streams[0].url);
  const offered = offeredUrl.searchParams.get('path') as string;
  assert.equal(offered, `/complete/codename-kaiju/${title}`);
  const folder = capture('altmount-v0.4.0-mkv-name-stream-folder.json').reply;
  const file = capture('altmount-v0.4.0-mkv-name-stream-file.json').reply;
  const get = (path: string) => fetch(`${base}/api/files/stream?path=${encodeURIComponent(path)}&download_key=${offeredUrl.searchParams.get('download_key')}`, { headers: { Range: 'bytes=0-0' } });
  const asFolder = await get(offered);
  assert.equal(asFolder.status, folder.status);
  assert.match(await asFolder.text(), /cannot stream directory/i);
  const asFile = await get(`${offered}/${title}`);
  assert.equal(asFile.status, file.status);
  await asFile.arrayBuffer();
});

// The setup fake answers Codename: Kaiju's first-start calls in the layout of the replies captured from a real
// v0.4.0 (tests/fixtures/backends/altmount-v0.4.0-setup-*.json).
test('fake AltMount setup replies have the real v0.4.0 layout', async () => {
  const { createAltmountSetupFake } = await import('../integration/parity/fake-altmount-setup.mjs');
  const fake = createAltmountSetupFake();
  const base = await listen(fake.handler);
  const call = async (method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...init.headers }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    return { status: r.status, json: (await r.json()) as any, cookie: r.headers.get('set-cookie') ?? '' };
  };
  const same = (got: unknown, name: string) => assert.deepEqual(shapeOf(got), shapeOf(fixture(name)), name);
  const login = { username: 'codename-kaiju', password: 'synthetic-pass-123' };
  same((await call('GET', '/api/auth/registration-status')).json, 'altmount-v0.4.0-setup-registration-status.json');
  const off = await call('POST', '/api/nzb/streams');
  assert.equal(off.status, 404);
  same(off.json, 'altmount-v0.4.0-setup-streams-integration-off.json');
  same((await call('POST', '/api/auth/register', { body: login })).json, 'altmount-v0.4.0-setup-register.json');
  const closed = await call('POST', '/api/auth/register', { body: { ...login, username: 'other' } });
  assert.equal(closed.status, 403);
  same(closed.json, 'altmount-v0.4.0-setup-register-closed.json');
  const loggedIn = await call('POST', '/api/auth/login', { body: login });
  same(loggedIn.json, 'altmount-v0.4.0-setup-login.json');
  const jwt = /JWT=([^;]+)/.exec(loggedIn.cookie)?.[1];
  assert.ok(jwt, 'the token comes as a JWT cookie');
  const headers = { Cookie: `JWT=${jwt}` };
  assert.equal((await call('GET', '/api/config', { headers: { Authorization: `Bearer ${jwt}` } })).status, 401, 'a Bearer token is refused, as on the real one');
  // A bare { enabled } changes nothing on the real one; the section must be wrapped.
  await call('PATCH', '/api/config/stremio', { headers, body: { enabled: true } });
  assert.equal(fake.state.stremio.enabled, false);
  await call('PATCH', '/api/config/stremio', { headers, body: { stremio: { enabled: true } } });
  assert.equal(fake.state.stremio.enabled, true);
  const bad = await call('POST', '/api/nzb/streams', { headers: { 'X-Api-Key': 'wrong' } });
  assert.equal(bad.status, 401);
  same(bad.json, 'altmount-v0.4.0-setup-streams-bad-key.json');
  const written = await call('POST', '/api/providers', { headers, body: { host: 'news.synthetic.invalid', port: 563, username: 'u', password: 'p',
    max_connections: 20, tls: true, insecure_tls: false, enabled: true, is_backup_provider: false } });
  same(written.json, 'altmount-v0.4.0-setup-provider.json');
  assert.equal('password' in written.json.data, false, 'AltMount never returns the password');
});
