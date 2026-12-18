// The Distributor in Codename: Kaiju: what AltMount is given while it is in use and what when it is not, the change-over, the
// login tests, Status and Codename: Kaiju's own checks through it, and the image. Its start and stop with the real
// server: tests/integration/distributor-built-in.mjs.
// Run: node --import tsx --test tests/unit/distributor-setup.test.ts
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import { configData, CONFIG_FILE, PLAYING_FILE } from '../../src/config/index.ts';
import { ensureBuiltInAltmount } from '../../src/backends/altmountSetup.ts';
import { grabSourceNzb } from '../../src/backends/sourceNzb.ts';
import { distributor, type DistributorHealth } from '../../src/distributor/index.ts';
import { enabledHealthCheckProviders } from '../../src/play/playTimeCheck.ts';
import { videoSending } from '../../src/play/playingFile.ts';
import { testUsenetLogin } from '../../src/health/usenetLoginTest.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { createUsenetProviderRoutes } from '../../src/routes/usenetProvider.ts';
import { getConnections } from '../../src/status/connections.ts';
import type { UsenetProvider } from '../../src/types.ts';
import { createAltmountSetupFake } from '../integration/parity/fake-altmount-setup.mjs';
import { scrambledRarSet } from '../integration/parity/fake-nntp.mjs';
import { captureLogs } from './capture-logs.ts';

const servers: (http.Server | net.Server)[] = [];
const listenHttp = async (handler: http.RequestListener): Promise<string> => {
  const s = http.createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`;
};

interface FakeNntpOptions {
  greeting?: string;
  authPassReply?: string;
  statReply?: string;
  bodyReply?: string;
}

const startFakeNntp = async (opts: FakeNntpOptions = {}) => {
  const seen: string[] = [];
  let connections = 0;
  const s = net.createServer(socket => {
    connections++;
    socket.on('error', () => {});
    socket.write(`${opts.greeting ?? '200 synthetic news ready'}\r\n`);
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('latin1');
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const cmd = buf.slice(0, i);
        buf = buf.slice(i + 2);
        seen.push(cmd);
        if (cmd.startsWith('AUTHINFO USER ')) socket.write('381 pass\r\n');
        else if (cmd.startsWith('AUTHINFO PASS ')) socket.write(`${opts.authPassReply ?? '281 ok'}\r\n`);
        else if (cmd.startsWith('STAT ')) socket.write(`${opts.statReply ?? '430 no such article'}\r\n`);
        else if (cmd.startsWith('BODY ')) socket.write(`${opts.bodyReply ?? '430 no such article'}\r\n`);
        else if (cmd.startsWith('QUIT')) { socket.write('205 bye\r\n'); socket.end(); }
        else socket.write('500 unknown\r\n');
      }
    });
  });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  servers.push(s);
  return {
    port: (s.address() as net.AddressInfo).port,
    seen,
    get connections() { return connections; },
  };
};

// Keep config writes off disk so parallel unit tests never race on config/config.json.
const origWrite = fs.writeFileSync;
const origRename = fs.renameSync;
const savedConfig = structuredClone(configData);
const savedEnv = {
  ALTMOUNT_BUILT_IN: process.env.ALTMOUNT_BUILT_IN,
  ALTMOUNT_URL: process.env.ALTMOUNT_URL,
};

function stubConfigDisk(t: TestContext) {
  t.mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, data: any, ...rest: any[]) => {
    if (typeof p === 'string' && p.startsWith(CONFIG_FILE)) return;
    return (origWrite as any)(p, data, ...rest);
  });
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === CONFIG_FILE) return;
    return origRename(from, to);
  });
}

function resetConfigData(overrides: Partial<typeof configData> = {}) {
  for (const k of Object.keys(configData)) delete (configData as any)[k];
  Object.assign(configData, { indexers: [], ...overrides });
}

after(() => {
  for (const s of servers) s.close();
  for (const k of Object.keys(configData)) delete (configData as any)[k];
  Object.assign(configData, savedConfig);
  if (savedEnv.ALTMOUNT_BUILT_IN === undefined) delete process.env.ALTMOUNT_BUILT_IN;
  else process.env.ALTMOUNT_BUILT_IN = savedEnv.ALTMOUNT_BUILT_IN;
  if (savedEnv.ALTMOUNT_URL === undefined) delete process.env.ALTMOUNT_URL;
  else process.env.ALTMOUNT_URL = savedEnv.ALTMOUNT_URL;
  try { fs.rmSync(PLAYING_FILE, { force: true }); } catch {}
});

const DOOR = { host: 'codename-kaiju', port: 1190, username: 'altmount-door', password: 'door-password-1', connections: 12 };
const REAL: UsenetProvider = {
  id: 'p1', name: 'Synthetic', host: 'news.example.invalid', port: 563, useTLS: true,
  username: 'real-user', password: 'real-password', enabled: true, type: 'pool', connections: 30,
};

/** A built-in AltMount, and the Distributor in use or not. `door` may be changed; `refused`: what configure() says. */
async function world(t: TestContext, { inUse, wrap = h => h }: { inUse: boolean; wrap?: (h: http.RequestListener) => http.RequestListener }) {
  stubConfigDisk(t);
  t.mock.timers.enable({ apis: ['setTimeout'] }); // a planned pass runs when the test says so
  const fake = createAltmountSetupFake();
  process.env.ALTMOUNT_BUILT_IN = 'true';
  const answer = wrap(fake.handler);
  let passes = 0;
  process.env.ALTMOUNT_URL = await listenHttp((req, res) => {
    if (req.url === '/api/auth/registration-status') passes++; // each pass asks it first
    answer(req, res);
  });
  resetConfigData({ healthChecks: { providers: [{ ...REAL }], maxTotalConnections: 8, verifyTlsCertificates: true } });
  const w = {
    fake, door: { ...DOOR } as typeof DOOR | null, refused: '',
    /** One pass: its error, and what it wrote to AltMount. */
    async pass() {
      const before = fake.mutations.length;
      let err = '';
      const logs = await captureLogs(async () => { err = await ensureBuiltInAltmount(); });
      return { err, wrote: fake.mutations.slice(before), logs };
    },
    /** The pass planned for `ms` from now runs, not one the test asks for; then a pass behind it: what it left to do. */
    async planned(ms: number) {
      const before = passes;
      await captureLogs(async () => {
        t.mock.timers.tick(ms - 1);
        for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
        assert.equal(passes, before, 'no pass before its time');
        t.mock.timers.tick(1);
        for (let i = 0; i < 5_000 && passes === before; i++) await new Promise(r => setImmediate(r));
        assert.equal(passes, before + 1, 'a pass was planned');
      });
      return w.pass();
    },
  };
  t.mock.method(distributor, 'inUse', () => inUse);
  t.mock.method(distributor, 'configure', async () => w.refused);
  t.mock.method(distributor, 'altmountDoor', () => w.door);
  return w;
}

test('in use: AltMount gets the door as its only provider and its own settings whole, and a second pass writes nothing', async t => {
  const w = await world(t, { inUse: true });
  const { state } = w.fake;
  state.memory_limit_mb = 1024;
  assert.equal((await w.pass()).err, '');

  assert.equal(state.providers.length, 1);
  const { id, ...provider } = state.providers[0];
  assert.equal(configData.altmountBuiltIn!.providerId, id);
  assert.deepEqual(provider, {
    host: 'codename-kaiju', port: 1190, username: 'altmount-door', password: 'door-password-1',
    max_connections: 12, min_connections_alive: 0, inflight_requests: 10, stat_inflight_requests: 100, stream_inflight_requests: 10,
    tls: false, insecure_tls: false, enabled: true, is_backup_provider: false, quota_bytes: 0, max_article_age_days: 0,
  });
  assert.equal(state.activeStreamInflight, 10, 'AltMount\'s pool was rebuilt with it');

  // `keep_me`: a field Codename: Kaiju does not set is written back as it was.
  assert.deepEqual(state.import, {
    max_processor_workers: 4, queue_processing_interval_seconds: 1, max_download_prefetch: 10,
    stream_headroom_connections: 0, failed_item_retention_hours: 1, segment_sample_percentage: 1, keep_me: 'preserved',
  });
  assert.deepEqual(state.streaming, { max_prefetch: 60, read_timeout_seconds: 120, keep_me: 'preserved' });
  assert.deepEqual(state.segment_cache, { enabled: false, memory_mb: 256, max_size_gb: 10, expiry_hours: 24, keep_me: 'preserved' });
  assert.deepEqual(state.health, { enabled: false, acceptable_missing_segments_percentage: 0, keep_me: 'preserved' });
  assert.deepEqual(state.par2_repair, { enabled: false, keep_me: 'preserved' });
  assert.deepEqual(state.stremio, { enabled: true, nzb_ttl_hours: 1, keep_me: 'preserved' });
  assert.deepEqual(state.sabnzbd, { delete_guard_max_folders: 50, keep_me: 'preserved' });
  assert.equal(state.memory_limit_mb, 0);

  assert.deepEqual((await w.pass()).wrote, []);

  // Only a number AltMount never shows differs: its pool is rebuilt all the same.
  Object.assign(state.providers[0], { stream_inflight_requests: 1 });
  state.activeStreamInflight = 1;
  configData.altmountBuiltIn!.providerSig = 'another';
  assert.equal((await w.pass()).err, '');
  assert.deepEqual([state.activeStreamInflight, state.providers[0].inflight_requests], [10, 10]);
});

test('not in use: exactly the Stremio switch and Codename: Kaiju\'s own provider, a film or not', async t => {
  const w = await world(t, { inUse: false });
  const untouched = structuredClone({ ...w.fake.state, users: [], providers: [], stremio: null, nextProviderId: 0, poolRebuilds: 0 });
  const filmEnds = videoSending();
  try {
    const { err, wrote } = await w.pass();
    assert.equal(err, '');
    assert.deepEqual(wrote, ['POST /api/auth/register', 'PATCH /api/config/stremio', 'POST /api/providers']);
    assert.deepEqual({ ...w.fake.state, users: [], providers: [], stremio: null, nextProviderId: 0, poolRebuilds: 0 }, untouched, 'AltMount\'s own settings are left alone');
    const [p] = w.fake.state.providers;
    assert.deepEqual([p.host, p.tls, p.max_connections], ['news.example.invalid', true, 22], 'the plan less what the checks may hold');
    configData.healthChecks!.providers[0].password = 'changed';
    assert.deepEqual((await w.pass()).wrote, [`PUT /api/providers/${p.id}`], 'a save reaches AltMount at once');
    assert.deepEqual((await w.pass()).wrote, []);
  } finally {
    filmEnds();
  }
});

test('AltMount is told of the door only once the Distributor has its config, and the pass is tried again until then', async t => {
  const w = await world(t, { inUse: true });
  w.refused = 'the Distributor did not start in time';
  w.door = null;
  const { err, wrote } = await w.pass();
  assert.match(err, /has no config: the Distributor did not start in time/);
  assert.deepEqual(wrote, ['POST /api/auth/register']);
  w.refused = '';
  w.door = { ...DOOR };
  assert.equal((await w.planned(1_000)).err, '');
  assert.equal(w.fake.state.providers[0].host, 'codename-kaiju');
});

test('with no provider in Codename: Kaiju AltMount gets its settings and no door', async t => {
  const w = await world(t, { inUse: true });
  w.door = null;
  assert.equal((await w.pass()).err, '');
  assert.deepEqual(w.fake.state.providers, []);
  assert.equal(w.fake.state.import.max_processor_workers, 4);
  assert.deepEqual((await w.pass()).wrote, []);
});

test('the change-over from a real provider: in its place, nothing beside it, also when it is stopped half-way', async t => {
  let failing = '';
  const w = await world(t, { inUse: true, wrap: handler => (req, res) => {
    if (failing && `${req.method} ${req.url}` === failing) { failing = ''; req.resume(); res.writeHead(503); return res.end(); }
    return handler(req, res);
  } });
  const real = { host: 'news.example.invalid', port: 563, username: 'real-user', password: 'real-password', max_connections: 22,
    tls: true, insecure_tls: false, enabled: true, is_backup_provider: false };
  w.fake.state.providers.push({ id: 'provider_real', ...real }, { id: 'provider_extra', ...real, host: 'backup.example.invalid' });
  // The playing file an earlier start left: nobody is watching now.
  fs.writeFileSync(PLAYING_FILE, 'left behind\n');
  failing = 'PATCH /api/config/providers';
  assert.match((await w.pass()).err, /provider update failed/);
  assert.equal(w.fake.state.providers.length, 2);

  failing = 'GET /api/config'; // the planned pass fails too, the one after it works
  assert.equal((await w.planned(1_000)).err, '');
  const logins = () => w.fake.state.providers.map(p => [p.id, p.host, p.tls, p.username, p.password]);
  const door = [['provider_real', 'codename-kaiju', false, 'altmount-door', 'door-password-1']];
  assert.deepEqual(logins(), door);
  assert.equal(w.fake.state.activeStreamInflight, 10);
  // A build made before this one kept the id and a digest of the real provider.
  Object.assign(w.fake.state.providers[0], real);
  Object.assign(configData.altmountBuiltIn!, { providerId: 'provider_real', providerSig: 'of the real one' });
  assert.equal((await w.pass()).err, '');
  assert.deepEqual(logins(), door);
});

test('a door an earlier build wrote without its password is written again, once', async t => {
  const w = await world(t, { inUse: true });
  assert.equal((await w.pass()).err, '');
  const [provider] = w.fake.state.providers;
  const { id, ...written } = provider;
  // As that build left it: everything right but the password, and its digest of the door kept.
  Object.assign(provider, { password: 'real-password', min_connections_alive: 2 });
  configData.altmountBuiltIn!.providerSig = crypto.createHash('sha256').update(JSON.stringify({ ...written, min_connections_alive: 2 })).digest('hex');
  assert.deepEqual((await w.pass()).wrote, [`PUT /api/providers/${id}`, 'PATCH /api/config/providers']);
  assert.deepEqual(w.fake.state.providers.map(p => [p.username, p.password]), [['altmount-door', 'door-password-1']]);
  assert.deepEqual((await w.pass()).wrote, []);
});

test('back to a Version without the Distributor: its one write gives AltMount the real provider again, also on a small plan', async t => {
  const w = await world(t, { inUse: true });
  assert.equal((await w.pass()).err, '');
  t.mock.method(distributor, 'inUse', () => false);
  Object.assign(configData.healthChecks!.providers[0], { connections: 8 });
  const { err, wrote } = await w.pass();
  assert.equal(err, '');
  assert.deepEqual(wrote, [`PUT /api/providers/${w.fake.state.providers[0].id}`]);
  assert.deepEqual(w.fake.state.providers.map(p => [p.host, p.port, p.tls, p.username, p.password, p.max_connections]),
    [['news.example.invalid', 563, true, 'real-user', 'real-password', 1]]);
});

test('a read-back names what AltMount did not keep, never a login; a wrong setting keeps no provider back and adds none', async t => {
  let dropped: RegExp | undefined;
  const w = await world(t, { inUse: true, wrap: handler => (req, res) => {
    if (!dropped || !`${req.method} ${req.url}`.match(dropped)) return handler(req, res);
    req.resume(); // says yes and does nothing
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: {}, success: true }));
  } });
  dropped = /^PATCH .*streaming$/;
  const first = await w.pass();
  assert.equal(first.err, 'AltMount did not keep what it was given: streaming.max_prefetch, streaming.read_timeout_seconds');
  assert.equal(configData.altmountBuiltIn!.settingsSig, undefined);
  assert.equal(w.fake.state.providers.length, 1);
  const rebuilds = w.fake.state.poolRebuilds;
  assert.match((await w.pass()).err, /streaming\.max_prefetch/);
  assert.deepEqual([w.fake.state.providers.length, w.fake.state.poolRebuilds], [1, rebuilds], 'the provider is not written again');

  dropped = /^(PATCH|PUT) .*providers/;
  w.fake.state.providers[0].username = 'real-user';
  w.fake.state.providers[0].host = 'news.example.invalid';
  const second = await w.pass();
  assert.match(second.err, /provider\.host, provider\.username$/);
  for (const secret of ['real-user', 'news.example.invalid', 'door-password-1', 'altmount-door']) assert.ok(!(second.err + second.logs).includes(secret), secret);
  dropped = undefined;
  assert.equal((await w.pass()).err, '');
  assert.equal(w.fake.state.providers[0].host, 'codename-kaiju');
});

test('a provider save waits while a video is being sent, then is made, also when AltMount does not answer at first', async t => {
  let down = false;
  const w = await world(t, { inUse: true, wrap: handler => (req, res) => {
    if (!down) return handler(req, res);
    req.resume(); res.writeHead(503); res.end();
  } });
  assert.equal((await w.pass()).err, '');
  const filmEnds = videoSending();
  try {
    w.door = { ...DOOR, connections: 24 };
    assert.deepEqual([(await w.pass()).wrote, w.fake.state.providers[0].max_connections], [[], 12]);
    const asked = w.fake.requests.length;
    t.mock.timers.tick(5_000);
    assert.equal(w.fake.requests.length, asked);
    down = true;
    filmEnds();
    assert.notEqual((await w.planned(5_000)).err, ''); // the film is over, AltMount is not there: two passes fail
    down = false;
    assert.equal((await w.planned(2_000)).err, '');
    assert.equal(w.fake.state.providers[0].max_connections, 24);
  } finally {
    filmEnds();
  }
});

test('Codename: Kaiju\'s own checks ask the Distributor\'s door once, whatever backup is switched on beside the main provider', async t => {
  const backup: UsenetProvider = { ...REAL, id: 'b1', type: 'backup' };
  const noAddress: UsenetProvider = { ...REAL, id: 'n1', host: '' };
  const off: UsenetProvider = { ...REAL, id: 'o1', enabled: false };
  resetConfigData({ healthChecks: { providers: [off, noAddress, backup, REAL], verifyTlsCertificates: true } });

  const inUse = t.mock.method(distributor, 'inUse', () => false);
  assert.deepEqual(enabledHealthCheckProviders(), [noAddress, backup, REAL]);
  inUse.mock.mockImplementation(() => true);
  const [door, ...more] = enabledHealthCheckProviders();
  assert.deepEqual(more, []);
  assert.deepEqual([door.id, door.name, door.host, door.port, door.useTLS], ['p1', 'Synthetic', '127.0.0.1', 1191, false]);
  assert.notEqual(door.password, REAL.password);
  resetConfigData({ healthChecks: { providers: [backup], verifyTlsCertificates: true } });
  assert.deepEqual(enabledHealthCheckProviders(), [], 'the Distributor does not serve a backup');
});

test('a login test goes through the Distributor while it is in use, saved or not, and so does the Usenet page\'s save', async t => {
  const realNntp = await startFakeNntp();
  const login = { host: '127.0.0.1', port: realNntp.port, useTLS: false, username: 'new-user', password: 'new-password' };
  resetConfigData({ healthChecks: { providers: [], verifyTlsCertificates: true } });
  const app = express();
  app.use(express.json());
  app.use(createUsenetProviderRoutes({
    getProviders: () => [], addProvider: p => ({ ...p, id: 'added' }), updateProvider: () => { throw new Error('unused'); },
    testLogin: testUsenetLogin, onProviderSaved: async () => '',
    getVerifyTlsCertificates: () => true, setVerifyTlsCertificates: () => { throw new Error('unused'); },
    altmount: () => { throw new Error('unused'); },
  }));
  const base = await listenHttp(app);
  const route = async (body: unknown) => {
    const r = await fetch(`${base}/provider`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const { ok, message } = await r.json() as { ok: boolean; message: string };
    return [r.status, ok, message];
  };

  const inUse = t.mock.method(distributor, 'inUse', () => false);
  assert.equal((await testUsenetLogin(login)).ok, true);
  assert.equal((await route({ ...login, connections: 20 }))[0], 200);
  assert.equal(realNntp.connections, 2);

  inUse.mock.mockImplementation(() => true);
  let answer: { ok: boolean; message: string; code?: number } = { ok: true, message: '', code: 281 };
  const asked = t.mock.method(distributor, 'loginTest', async () => answer);
  assert.deepEqual(await testUsenetLogin({ ...login, verifyTlsCertificates: false }), { ok: true, message: 'Connected' });
  const [sent] = asked.mock.calls[0].arguments as any[];
  assert.deepEqual([sent.host, sent.port, sent.useTLS, sent.username, sent.password, sent.verifyTlsCertificates], ['127.0.0.1', realNntp.port, false, 'new-user', 'new-password', false]);
  assert.deepEqual(await route({ ...login, connections: 20 }), [200, true, 'Connected, 20 connections allowed']);
  assert.equal(asked.mock.callCount(), 2);

  // `rejected`: the start-up check does not send it again (`unclear`: once more).
  const told = async (code: number | undefined, message: string) => {
    answer = { ok: false, message, ...(code === undefined ? {} : { code }) };
    const r = await testUsenetLogin(login);
    assert.ok(!r.ok && r.message.length > 10);
    return [r.rejected ?? false, r.unclear ?? false];
  };
  assert.deepEqual(await told(481, 'authentication rejected'), [true, true]);
  assert.deepEqual(await told(481, 'wrong password'), [true, false]);
  assert.deepEqual(await told(481, 'too many connections'), [false, false]);
  assert.deepEqual(await told(480, 'authentication required'), [true, false]);
  assert.deepEqual(await told(502, 'access denied'), [false, false]);
  assert.deepEqual(await told(0, 'connection refused'), [false, false]);
  assert.deepEqual(await told(undefined, 'the Distributor is not running'), [false, false]);
  answer = { ok: false, message: 'authentication rejected', code: 481 };
  assert.deepEqual(await route({ ...login, connections: 20 }), [422, false, 'Login failed: the server rejected the username or password. Check both.']);
  answer = { ok: false, message: 'connection refused', code: 0 };
  assert.deepEqual(await route({ ...login, connections: 20 }), [422, false, 'Couldn\'t log in to the server (connection refused). Check the server address, port and TLS.']);
  assert.equal(realNntp.connections, 2, 'nothing went straight to the provider');
});

test('Status says what the Distributor knows of the provider, and only a login or an open connection makes it Connected', async t => {
  const realNntp = await startFakeNntp();
  resetConfigData({ healthChecks: { providers: [{ ...REAL, host: '127.0.0.1', port: realNntp.port, useTLS: false }], verifyTlsCertificates: true } });
  let health: DistributorHealth | null = null;
  let login: { ok: boolean; message: string; code?: number } = { ok: true, message: '', code: 281 };
  const inUse = t.mock.method(distributor, 'inUse', () => true);
  t.mock.method(distributor, 'health', async () => health);
  const tried = t.mock.method(distributor, 'loginTest', async () => login);
  const state = async () => { const { provider: p } = await getConnections({ fresh: true }); return [p.tone, p.state]; };

  assert.deepEqual(await state(), ['danger', 'Not answering'], 'it is not up');
  health = { configured: false, open: 0, loginError: '' };
  assert.deepEqual(await state(), ['danger', 'Not answering']);
  health = { configured: true, open: 0, loginError: 'authentication rejected' };
  assert.deepEqual(await state(), ['danger', 'Login failed']);
  health = { configured: true, open: 3, loginError: '' };
  assert.deepEqual(await state(), ['ok', 'Connected']);
  health = { configured: true, open: 3, loginError: 'too many connections' };
  assert.deepEqual(await state(), ['warn', 'Connected in part']);
  assert.equal(tried.mock.callCount(), 0);

  // Nothing open says nothing: the pool closes idle connections.
  health = { configured: true, open: 0, loginError: '' };
  assert.deepEqual(await state(), ['ok', 'Connected']);
  login = { ok: false, message: 'authentication rejected', code: 481 };
  assert.deepEqual(await state(), ['danger', 'Login failed']);
  login = { ok: false, message: 'connection timed out', code: 0 };
  assert.deepEqual(await state(), ['danger', 'Not answering']);
  assert.equal(realNntp.connections, 0);
  inUse.mock.mockImplementation(() => false);
  assert.deepEqual(await state(), ['ok', 'Connected']);
  assert.equal(realNntp.connections, 1);
});

test('Unscramble reads through the Distributor\'s door while it is in use', async t => {
  const realNntp = await startFakeNntp();
  const door = await startFakeNntp();
  resetConfigData({ healthChecks: { providers: [{ ...REAL, host: '127.0.0.1', port: realNntp.port, useTLS: false }], maxTotalConnections: 8, verifyTlsCertificates: true } });
  t.mock.method(distributor, 'inUse', () => true);
  t.mock.method(distributor, 'ownDoor', (p: UsenetProvider) => ({ ...p, port: door.port }));
  const nzbUrl = 'http://127.0.0.1/scrambled-door-test.nzb';
  cacheNzbContent(nzbUrl, scrambledRarSet({ base: 'doortest', parts: 3 }).nzb);
  await captureLogs(async () => { await assert.rejects(grabSourceNzb({ nzbUrl, title: 'Scrambled.Door.Test', contentType: 'movie' })); });
  assert.deepEqual([realNntp.connections, door.connections > 0], [0, true]);
});

test('the image: the Go program is built for the image\'s own system, with no default that would win over it', () => {
  const stage = /^FROM --platform=\$BUILDPLATFORM golang:[\s\S]*?(?=^FROM )/m.exec(fs.readFileSync(path.resolve('Dockerfile'), 'utf8'))![0];
  for (const arg of ['TARGETOS', 'TARGETARCH']) assert.match(stage, new RegExp(`^ARG ${arg}$`, 'm'));
  assert.match(stage, /GOOS=\$\{TARGETOS\} GOARCH=\$\{TARGETARCH\} go build/);
});
