// The Distributor's client (src/distributor/): the program run as a child, its config, the checks, and what a program that
// was started again is told. Against the stand-in program (fake-distributor.mjs). Every wait is for something that
// happened; the program's own waits run on fake time.
// Run: node --import tsx --test tests/unit/distributor-client.test.ts
import { test as nodeTest, afterEach, beforeEach, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, configData, CONFIG_FILE } from '../../src/config/index.ts';
import { createDistributor, type CheckVerdict, type Distributor, type DistributorNotice } from '../../src/distributor/index.ts';
import type { UsenetProvider } from '../../src/types.ts';
import { FakeDistributor } from '../integration/parity/fake-distributor.mjs';

/** A test that waits for something that never comes fails, instead of holding the whole run. */
const test = (name: string, fn: (t: TestContext) => Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);

const ENV = ['KAIJU_DISTRIBUTOR_BIN', 'KAIJU_DISTRIBUTOR_HOST', 'ALTMOUNT_BUILT_IN', 'STANDIN_CTRL_SOCK', 'STANDIN_NEVER_READY', 'STANDIN_NO_NOTICES'];
const savedEnv = new Map(ENV.map(name => [name, process.env[name]]));
const savedConfig = structuredClone(configData);

let fake: FakeDistributor;
let dist: Distributor;
let lines: string[];
let lineWaiters: { pattern: RegExp; resolve: () => void }[];
/** config.json as last saved: kept off the disk, which other test files share. */
let onDisk: any;
let diskFull: boolean;

/** The next log line like this one is written. */
const logged = (pattern: RegExp) => new Promise<void>(resolve => { lineWaiters.push({ pattern, resolve }); });

beforeEach(async () => {
  for (const name of ENV) delete process.env[name];
  for (const k of Object.keys(configData)) delete (configData as any)[k];
  Object.assign(configData, structuredClone(savedConfig));
  delete configData.distributor;

  onDisk = undefined;
  diskFull = false;
  const write = fs.writeFileSync, rename = fs.renameSync;
  let written = '';
  mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, data: any, ...rest: any[]) => {
    if (!String(p).startsWith(CONFIG_FILE)) return (write as any)(p, data, ...rest);
    if (diskFull) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    written = data;
  });
  mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) !== CONFIG_FILE) return rename(from, to);
    onDisk = JSON.parse(written);
  });

  lines = [];
  lineWaiters = [];
  mock.method(console, 'log', (line: unknown) => {
    lines.push(String(line));
    for (const w of lineWaiters.filter(w => w.pattern.test(String(line)))) {
      lineWaiters.splice(lineWaiters.indexOf(w), 1);
      w.resolve();
    }
  });
  mock.method(console, 'error', () => {});

  fake = await FakeDistributor.create();
  Object.assign(process.env, fake.env, { KAIJU_DISTRIBUTOR_HOST: '127.0.0.1' });
  dist = createDistributor();
});

afterEach(async () => {
  mock.timers.reset();
  await dist.stop();
  await fake.close();
  mock.restoreAll();
  for (const [name, value] of savedEnv) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  for (const k of Object.keys(configData)) delete (configData as any)[k];
  Object.assign(configData, savedConfig);
});

function setProvider(overrides: Partial<UsenetProvider> = {}, verifyTlsCertificates = true): UsenetProvider {
  const provider: UsenetProvider = {
    id: 'prov-1', name: 'Example Usenet', host: 'news.secret-usenet.example', port: 563, useTLS: true,
    username: 'usenet-secret-user', password: 'usenet-secret-password', enabled: true, type: 'pool', connections: 30, ...overrides,
  };
  configData.healthChecks = { providers: [provider], verifyTlsCertificates };
  return provider;
}

/** Starts it and waits until it takes checks. */
async function up() {
  const started = fake.waitFor('started');
  const notices = fake.waitFor('notices_open');
  dist.start();
  assert.equal(await dist.configure(), '');
  await notices;
  return started;
}

/** Ends the child as a crash does, and waits until Codename: Kaiju has seen it: its wait to start the next one then runs. */
async function crash(child: { send: (cmd: Record<string, unknown>) => void }) {
  const seen = logged(/exited with code 1/);
  child.send({ cmd: 'crash', code: 1 });
  await seen;
}

const why = (v: CheckVerdict) => (v.ok ? 'ok' : v.why);
const event = (type: string, yes: number, ms: number, reason?: string) => JSON.stringify({ type, yes, asked: yes, ms, reason }) + '\n';
/** Lets what is already under way on this machine finish: nothing is waited for by the clock. */
const aFewTurns = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

test('it is in use with the program and either the built-in AltMount or KAIJU_DISTRIBUTOR_HOST', async () => {
  setProvider();
  process.env.KAIJU_DISTRIBUTOR_BIN = path.join(fake.dir, 'does-not-exist');
  process.env.ALTMOUNT_BUILT_IN = 'true';
  assert.equal(dist.inUse(), false, 'no program');
  assert.equal(await dist.configure(), '');
  assert.equal(onDisk, undefined, 'an image without the program: nothing is written to config.json');
  assert.equal(configData.distributor, undefined);

  process.env.KAIJU_DISTRIBUTOR_BIN = fake.binPath;
  delete process.env.ALTMOUNT_BUILT_IN;
  delete process.env.KAIJU_DISTRIBUTOR_HOST;
  assert.equal(dist.inUse(), false, 'the program alone');
  dist.start();
  const unstarted = dist.check({ id: 'unstarted', pieces: ['a'] });
  assert.deepEqual([why(await unstarted.send), why(await unstarted.gate)], ['stopped', 'stopped']);
  assert.equal(await dist.health(), null);

  process.env.ALTMOUNT_BUILT_IN = 'true';
  assert.equal(dist.inUse(), true);
  delete process.env.ALTMOUNT_BUILT_IN;
  process.env.KAIJU_DISTRIBUTOR_HOST = 'host.example';
  assert.equal(dist.inUse(), true);
  assert.equal(await dist.configure(), 'the Distributor is not running');
});

test('a start: the flags, a private socket folder, the config, AltMount\'s saved login and the two doors', async () => {
  const provider = setProvider({}, false);
  configData.distributor = { settings: { quiet_zone_ms: 95 } };
  process.env.KAIJU_DISTRIBUTOR_HOST = 'host.test.local';
  assert.equal(dist.altmountDoor(), null, 'nothing to tell AltMount before the program has its config');

  const { msg } = await up();
  assert.deepEqual(msg.argv, ['-socket', msg.socketPath, '-altmount', ':1190', '-kaiju', '127.0.0.1:1191']);
  assert.equal(fs.statSync(path.dirname(msg.socketPath)).mode & 0o777, 0o700, 'only this user can open the socket\'s folder');

  const sent = (await fake.call('PUT', '/v1/config')).msg.json;
  assert.deepEqual(sent.provider, { host: provider.host, port: 563, tls: true, verify_tls: false, username: provider.username, password: provider.password });
  assert.equal(sent.plan_connections, 30);
  assert.deepEqual(sent.settings, { quiet_zone_ms: 95 }, 'only the numbers that were set: the others are the program\'s own');
  assert.notEqual(sent.backends.altmount.username, sent.backends.kaiju.username);
  assert.deepEqual(onDisk.distributor.altmountLogin, sent.backends.altmount, 'AltMount\'s login is kept');
  assert.ok(!JSON.stringify(onDisk).includes(sent.backends.kaiju.password), 'Codename: Kaiju\'s own is not');
  assert.equal('distributor' in config, false, 'never in the app\'s settings');

  assert.deepEqual(dist.altmountDoor(), { host: 'host.test.local', port: 1190, ...sent.backends.altmount, connections: 12 });
  assert.deepEqual(dist.ownDoor(provider), { ...provider, host: '127.0.0.1', port: 1191, useTLS: false, ...sent.backends.kaiju });
  delete process.env.KAIJU_DISTRIBUTOR_HOST;
  process.env.ALTMOUNT_BUILT_IN = 'true';
  assert.equal(dist.altmountDoor()!.host, 'codename-kaiju');

  // Nothing changed: nothing is sent. A provider with no plan: the 20 the Usenet form shows, and AltMount's share is the program's.
  assert.equal(await dist.configure(), '');
  fake.replies.set('PUT /v1/config', { status: 200, body: { altmount_connections: 8 } });
  setProvider({ connections: undefined });
  assert.equal(await dist.configure(), '');
  const configs = fake.heard.filter(m => m.url === '/v1/config');
  assert.deepEqual(configs.map(m => m.json.plan_connections), [30, 20]);
  assert.deepEqual(configs[1].json.backends, sent.backends, 'the same logins');
  assert.equal(dist.altmountDoor()!.connections, 8);

  const again = createDistributor();
  assert.notEqual(again.ownDoor(provider).password, sent.backends.kaiju.password, 'its own login is new at each start');
});

test('a check\'s events: split anywhere, send before the gate, bad, slow and incomplete, a line that is no event, and stop', async () => {
  setProvider();
  await up();

  const c1 = dist.check({ id: 'copy-1', pieces: ['m1', 'm2', 'm3'], extras: ['e1'], firstPieces: ['m1'], episodes: 2 });
  const r1 = await fake.check('copy-1');
  assert.deepEqual(r1.msg.json, { id: 'copy-1', backend: 'altmount', pieces: ['m1', 'm2', 'm3'], extras: ['e1'], first_pieces: ['m1'], episodes: 2 });
  let gateSettled = false;
  void c1.gate.then(() => { gateSettled = true; });
  const write = (h: typeof r1, chunk: string) => h.send({ cmd: 'check_write', reqId: h.msg.reqId, chunk });
  const end = (h: typeof r1, chunk: string) => h.send({ cmd: 'check_end', reqId: h.msg.reqId, chunk });
  r1.send({ cmd: 'check_head', reqId: r1.msg.reqId });
  const send = event('send', 300, 420), gate = event('gate', 750, 910);
  write(r1, 'null\n[1]\nnot json\n' + send.slice(0, 11));
  write(r1, send.slice(11, 25));
  write(r1, send.slice(25) + gate.slice(0, 14));
  assert.deepEqual(await c1.send, { ok: true, yes: 300, ms: 420 });
  assert.equal(gateSettled, false);
  end(r1, gate.slice(14));
  assert.deepEqual(await c1.gate, { ok: true, yes: 750, ms: 910 });

  const c2 = dist.check({ id: 'copy-2', pieces: ['a', 'b'] });
  end(await fake.check('copy-2'), event('send', 300, 300) + event('bad', 412, 610, 'missing_430'));
  assert.deepEqual(await c2.send, { ok: true, yes: 300, ms: 300 });
  assert.deepEqual(await c2.gate, { ok: false, why: 'bad', reason: 'missing_430', yes: 412, ms: 610 });

  for (const type of ['slow', 'incomplete']) {
    const c = dist.check({ id: type, pieces: ['a'] });
    end(await fake.check(type), event(type, 42, 4500));
    const short = { ok: false, why: type, reason: type, yes: 42, ms: 4500 };
    assert.deepEqual([await c.send, await c.gate], [short, short]);
  }

  const c4 = dist.check({ id: 'copy-4', pieces: ['a'] });
  const r4 = await fake.check('copy-4');
  r4.send({ cmd: 'check_head', reqId: r4.msg.reqId });
  c4.stop();
  await fake.waitFor('check_closed', m => m.copyId === 'copy-4');
  assert.deepEqual([why(await c4.send), why(await c4.gate)], ['stopped', 'stopped']);

  // No config yet says nothing of the copy; another refusal means the copy could not be checked.
  for (const [status, expected] of [[409, 'stopped'], [400, 'incomplete']] as const) {
    const c = dist.check({ id: `refused-${status}`, pieces: ['a'] });
    const r = await fake.check(`refused-${status}`);
    r.send({ cmd: 'check_head', reqId: r.msg.reqId, status, body: { error: 'in words' } });
    assert.equal(why(await c.gate), expected);
  }
});

test('a check and a copy call made during a start wait for the config\'s answer, not for ready', async () => {
  setProvider();
  fake.replies.delete('PUT /v1/config');
  dist.start();
  const check = dist.check({ id: 'early', pieces: ['a'] });
  const asked = await fake.call('PUT', '/v1/config');
  const forgotten = dist.forget('another');
  await fake.waitFor('notices_open'); // ready was seen, and asked its own question
  await aFewTurns();
  assert.deepEqual(fake.heard.filter(m => m.kind === 'check_request' || m.method === 'DELETE'), [], 'nothing goes out before the answer');

  asked.send({ cmd: 'reply', reqId: asked.msg.reqId, status: 200, body: { altmount_connections: 12 } });
  const early = await fake.check('early');
  early.send({ cmd: 'check_end', reqId: early.msg.reqId, chunk: event('gate', 1, 5) });
  assert.equal(why(await check.gate), 'ok');
  const del = await fake.call('DELETE', '/v1/copies/another');
  del.send({ cmd: 'reply', reqId: del.msg.reqId, status: 404 });
  await forgotten;
});

test('a child that is not ready in 10 s is ended and started again, and a check that waited for it ends stopped', async () => {
  setProvider();
  mock.timers.enable({ apis: ['setTimeout'] });
  process.env.STANDIN_NEVER_READY = '1';
  dist.start();
  const hung = await fake.waitFor('started');
  const check = dist.check({ id: 'waits', pieces: ['a'] });
  delete process.env.STANDIN_NEVER_READY;
  const seen = logged(/stopped by SIGKILL/);
  mock.timers.tick(9_999);
  await aFewTurns();
  assert.ok(!lines.some(l => /not ready/.test(l)), 'not before 10 s');
  mock.timers.tick(1);
  await seen;
  assert.deepEqual([why(await check.send), why(await check.gate)], ['stopped', 'stopped']);
  mock.timers.tick(0);
  assert.notEqual((await fake.waitFor('started')).msg.pid, hung.msg.pid);
  await fake.call('PUT', '/v1/config');
});

test('a check never waits for ever: a provider whose config never gets an answer ends it stopped', async () => {
  setProvider();
  fake.replies.delete('PUT /v1/config');
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  dist.start();
  const check = dist.check({ id: 'waits', pieces: ['a'] });
  await fake.call('PUT', '/v1/config');
  mock.timers.tick(15_000);
  assert.equal(why(await check.gate), 'stopped');
});

test('a config that fails at a start is sent again with a growing wait; one the program refuses is not', async () => {
  setProvider();
  fake.replies.set('PUT /v1/config', { status: 500, body: { error: 'busy' } });
  mock.timers.enable({ apis: ['setTimeout'] });
  const failed = logged(/config failed: busy/);
  dist.start();
  await fake.call('PUT', '/v1/config');
  await failed;
  mock.timers.tick(999);
  await aFewTurns();
  const configs = () => fake.heard.filter(m => m.url === '/v1/config').length;
  assert.equal(configs(), 1);
  mock.timers.tick(1);
  await fake.call('PUT', '/v1/config');
  assert.equal(await dist.configure(), 'busy'); // the third: it also waits for the second's answer
  mock.timers.tick(3_999);
  await aFewTurns();
  assert.equal(configs(), 3);
  fake.replies.set('PUT /v1/config', { status: 400, body: { error: 'plan_connections is out of range' } });
  const refused = logged(/config failed: plan_connections/);
  const check = dist.check({ id: 'waits', pieces: ['a'] });
  mock.timers.tick(1);
  await refused;
  assert.equal(why(await check.gate), 'stopped', 'no check waits for a config that is refused');
  assert.equal(dist.altmountDoor(), null);
  mock.timers.tick(60_000);
  await aFewTurns();
  assert.equal(configs(), 4, 'the same one would be refused again');
  fake.replies.set('PUT /v1/config', { status: 200, body: { altmount_connections: 2 } });
  assert.equal(await dist.configure(), '', 'a save sends another');
  assert.equal(lines.filter(l => /config failed: busy/.test(l)).length, 1, 'one line for a run of the same failure');
});

test('a config.json that cannot be saved: the login works from memory, is said in the log, and is saved later', async () => {
  setProvider();
  diskFull = true;
  await up();
  const login = (await fake.call('PUT', '/v1/config')).msg.json.backends.altmount;
  assert.equal(dist.altmountDoor()!.password, login.password);
  assert.ok(lines.some(l => /login could not be saved/.test(l)));
  assert.equal(onDisk, undefined);
  diskFull = false;
  setProvider({ connections: 31 });
  assert.equal(await dist.configure(), '');
  assert.deepEqual((onDisk as any).distributor.altmountLogin, login);
});

test('a crash: the check under way ends stopped, the next child gets the same config, then the copies as they stood, then new checks', async () => {
  setProvider();
  const first = await up();
  const config1 = (await fake.call('PUT', '/v1/config')).msg.json;
  const notices: DistributorNotice[] = [];
  dist.onNotice(() => { throw new Error('a listener that fails'); });
  let heardNotice!: () => void;
  const gotNotice = new Promise<void>(r => { heardNotice = r; });
  const off = dist.onNotice(n => { notices.push(n); heardNotice(); });

  const start = async (id: string, chunk: string) => {
    const check = dist.check({ id, pieces: [`${id}-p1`, `${id}-p2`], extras: [`${id}-x`], episodes: 3 });
    const r = await fake.check(id);
    r.send({ cmd: 'check_head', reqId: r.msg.reqId });
    r.send({ cmd: 'check_write', reqId: r.msg.reqId, chunk });
    return check;
  };
  const answer = async (call: Promise<void>, method: string, url: string, status = 204) => {
    const r = await fake.call(method, url);
    r.send({ cmd: 'reply', reqId: r.msg.reqId, status });
    await call;
  };
  await (await start('plays', event('gate', 750, 900))).gate;
  await answer(dist.playing('plays', true), 'POST', '/v1/copies/plays/playing');
  await (await start('refused', event('send', 300, 200))).send;
  await answer(dist.refuse('refused'), 'POST', '/v1/copies/refused/refuse');
  await (await start('bad', event('bad', 12, 200, 'missing_430'))).gate;
  await (await start('forgotten', event('gate', 1, 1))).gate;
  await answer(dist.forget('forgotten'), 'DELETE', '/v1/copies/forgotten');
  const running = await start('running', event('send', 300, 200));
  await running.send;

  fake.replies.delete('POST /v1/copies');
  await crash(first);
  assert.equal(why(await running.gate), 'stopped');
  const late = dist.check({ id: 'late', pieces: ['l'] });

  const second = await fake.waitFor('started');
  assert.notEqual(second.msg.pid, first.msg.pid);
  assert.notEqual(second.msg.socketPath, first.msg.socketPath);
  assert.deepEqual((await fake.call('PUT', '/v1/config')).msg.json, config1);
  const restored = [];
  for (let i = 0; i < 4; i++) restored.push(await fake.call('POST', '/v1/copies'));
  assert.deepEqual(Object.fromEntries(restored.map(r => [r.msg.json.id, r.msg.json.restore])), {
    plays: { verified: true, refused: false, playing: true },
    refused: { verified: true, refused: true, playing: false },
    bad: { verified: false, refused: true, playing: false },
    running: { verified: true, refused: false, playing: false },
  });
  assert.deepEqual({ ...restored[0].msg.json, restore: undefined },
    { id: 'plays', backend: 'altmount', pieces: ['plays-p1', 'plays-p2'], extras: ['plays-x'], episodes: 3, restore: undefined });
  await aFewTurns();
  assert.ok(!fake.heard.some(m => m.json?.id === 'late'), 'no new check before the copies are back');
  for (const r of restored) r.send({ cmd: 'reply', reqId: r.msg.reqId, status: r.msg.json.id === 'bad' ? 500 : 204 });
  const lateAsked = await fake.check('late');
  lateAsked.send({ cmd: 'check_end', reqId: lateAsked.msg.reqId, chunk: event('gate', 1, 1) });
  assert.equal(why(await late.gate), 'ok');
  assert.ok(lines.some(l => /a copy could not be restored/.test(l)));

  await fake.waitFor('notices_open');
  const line = JSON.stringify({ type: 'big_hole', copy: 'plays', missing: 6, at: 120, of: 500 }) + '\n';
  second.send({ cmd: 'notice_write', chunk: 'null\n' + line.slice(0, 17) });
  second.send({ cmd: 'notice_write', chunk: line.slice(17) });
  await gotNotice;
  assert.deepEqual(notices, [{ type: 'big_hole', copy: 'plays', missing: 6, at: 120, of: 500 }]);
  off();
});

test('refuse and playing: a copy the program lost is registered as it stands, one nobody knows is an error, and refuse ends its check', async () => {
  setProvider();
  await up();
  fake.replies.delete('POST /v1/copies');
  for (const call of [dist.refuse('nobody/1'), dist.playing('nobody/1', true)]) {
    const r = await fake.waitFor('http_request', m => m.url.startsWith('/v1/copies/nobody%2F1/'));
    r.send({ cmd: 'reply', reqId: r.msg.reqId, status: 404, body: { error: 'copy not found' } });
    await assert.rejects(call, /copy not found/);
  }

  const check = dist.check({ id: 'known', pieces: ['a'] });
  await fake.check('known');
  const refused = dist.refuse('known');
  assert.equal(why(await check.gate), 'stopped');
  const r = await fake.call('POST', '/v1/copies/known/refuse');
  r.send({ cmd: 'reply', reqId: r.msg.reqId, status: 404, body: { error: 'copy not found' } });
  const again = await fake.call('POST', '/v1/copies');
  assert.deepEqual(again.msg.json.restore, { verified: false, refused: true, playing: false });
  again.send({ cmd: 'reply', reqId: again.msg.reqId, status: 204 });
  await refused;
});

test('the waits before a restart: none, 1, 2, 4, 8, then 10 s each, and none again after a minute up', async () => {
  setProvider();
  mock.timers.enable({ apis: ['setTimeout'] });
  // Each child's start makes its socket folder, in the same turn: so a start is seen the moment it is made.
  const starts = () => (fs.mkdtempSync as any).mock.callCount();
  mock.method(fs, 'mkdtempSync');
  let child = await up();
  for (const wait of [0, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000]) {
    await crash(child);
    const before = starts();
    if (wait > 0) {
      mock.timers.tick(wait - 1);
      assert.equal(starts(), before, `not before ${wait} ms`);
    }
    mock.timers.tick(wait > 0 ? 1 : 0);
    assert.equal(starts(), before + 1, `after ${wait} ms`);
    child = await fake.waitFor('started');
    assert.equal(await dist.configure(), '');
  }
  mock.timers.tick(60_000);
  await crash(child);
  const before = starts();
  mock.timers.tick(0);
  assert.equal(starts(), before + 1, 'at once again');
  await fake.waitFor('started');
});

test('a call that gets no answer fails after 5 s; a check and the notices have no limit', async () => {
  setProvider();
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const started = await up();
  const check = dist.check({ id: 'long', pieces: ['p1'] });
  const long = await fake.check('long');
  long.send({ cmd: 'check_head', reqId: long.msg.reqId });

  const playing = dist.playing('long', true);
  assert.deepEqual((await fake.call('POST', '/v1/copies/long/playing')).msg.json, { playing: true });
  mock.timers.tick(5_000);
  await assert.rejects(playing, /did not answer in time/);
  await fake.call('PUT', '/v1/config');
  fake.replies.delete('PUT /v1/config');
  setProvider({ connections: 5 });
  const configured = dist.configure();
  await fake.call('PUT', '/v1/config');
  mock.timers.tick(5_000);
  assert.match(await configured, /did not answer in time/);

  long.send({ cmd: 'check_end', reqId: long.msg.reqId, chunk: event('gate', 1, 10_000) });
  assert.equal(why(await check.gate), 'ok');
  const notice = new Promise<DistributorNotice>(r => dist.onNotice(r));
  started.send({ cmd: 'notice_write', chunk: JSON.stringify({ type: 'hole', copy: 'long', missing: 1, at: 5, of: 10 }) + '\n' });
  assert.deepEqual(await notice, { type: 'hole', copy: 'long', missing: 1, at: 5, of: 10 });
});

test('a hole at the first or the last piece is passed on, and a notice without its counts in numbers is not', async () => {
  setProvider();
  const started = await up();
  const heard: DistributorNotice[] = [];
  let last!: () => void;
  const gotLast = new Promise<void>(r => { last = r; });
  dist.onNotice(n => { heard.push(n); if (n.copy === 'last') last(); });
  const first = { type: 'hole', copy: 'c', missing: 1, at: 0, of: 100 };
  const end = { type: 'big_hole', copy: 'last', missing: 5, at: 99, of: 100 };
  const invalid = [
    { ...first, of: undefined }, { ...first, of: null }, { ...first, at: '0' }, { ...first, missing: undefined },
    { ...first, copy: 7 }, { ...first, type: 'small_hole' },
  ];
  started.send({ cmd: 'notice_write', chunk: [first, ...invalid, end].map(n => `${JSON.stringify(n)}\n`).join('') });
  await gotLast;
  assert.deepEqual(heard, [first, end]);
});

test('notices that keep ending are asked for again with a growing wait, and said once', async () => {
  setProvider();
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  process.env.STANDIN_NO_NOTICES = '1';
  const again = /the notices ended/;
  const ended = logged(again);
  await up();
  await ended;
  for (const wait of [250, 500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000]) {
    mock.timers.tick(wait - 1);
    await aFewTurns();
    const before = fake.heard.filter(m => m.kind === 'notices_open').length;
    const opened = fake.waitFor('notices_open');
    const closed = fake.waitFor('notices_closed');
    mock.timers.tick(1);
    await opened;
    assert.equal(fake.heard.filter(m => m.kind === 'notices_open').length, before + 1, `one more after ${wait} ms`);
    await closed;
    await aFewTurns();
  }
  assert.equal(lines.filter(l => again.test(l)).length, 1);
});

test('stop: stdin closes, the socket folder goes, the check under way ends, and nothing is started again', async () => {
  setProvider();
  const started = await up();
  const check = dist.check({ id: 'stop-copy', pieces: ['p1'] });
  await fake.check('stop-copy');
  mock.timers.enable({ apis: ['setTimeout'] });
  const stopped = dist.stop();
  assert.deepEqual([why(await check.send), why(await check.gate)], ['stopped', 'stopped']);
  await stopped;
  await fake.waitFor('stdin_closed');
  assert.equal(fs.existsSync(path.dirname(started.msg.socketPath)), false);
  mock.timers.tick(60_000);
  await aFewTurns();
  assert.equal(fake.heard.filter(m => m.kind === 'started').length, 1);
  assert.equal(await dist.health(), null);
  await assert.rejects(dist.refuse('stop-copy'), /not running/);
});

test('a start while the last child is still ending waits for its end, and works', async () => {
  setProvider();
  const first = await up();
  mock.method(fs, 'mkdtempSync');
  const stopped = dist.stop();
  dist.start();
  assert.equal((fs.mkdtempSync as any).mock.callCount(), 0, 'the doors\' ports are the first one\'s until it ends');
  await stopped;
  const { msg } = await fake.waitFor('started');
  assert.notEqual(msg.pid, first.msg.pid);
  const check = dist.check({ id: 'after', pieces: ['p1'] });
  const r = await fake.check('after');
  r.send({ cmd: 'check_end', reqId: r.msg.reqId, chunk: event('gate', 1, 1) });
  assert.equal(why(await check.gate), 'ok');
  assert.ok(fs.existsSync(msg.socketPath), 'the first one\'s end took only its own folder');
});

test('the socket folder goes with Codename: Kaiju, also when nothing stops the Distributor first', async () => {
  const app = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    'const { createDistributor } = await import("./src/distributor/index.ts"); createDistributor().start(); process.stdin.once("data", () => process.exit(0));',
  ], { env: { ...process.env, ...fake.env }, stdio: ['pipe', 'ignore', 'inherit'] });
  const { msg, gone } = await fake.waitFor('started');
  assert.ok(fs.existsSync(path.dirname(msg.socketPath)));
  app.stdin.write('end\n');
  await once(app, 'exit');
  assert.equal(fs.existsSync(path.dirname(msg.socketPath)), false);
  await gone; // and the child with it
});

test('a login test: any provider, before there is a config, with the form\'s certificate switch, and its answer in words', async () => {
  const unsaved = { id: 'new', name: 'New', host: 'news.new.example', port: 119, useTLS: false, username: 'new-user', password: 'new-password', enabled: true, type: 'pool' as const };
  configData.healthChecks = { providers: [], verifyTlsCertificates: true };
  assert.deepEqual(await dist.loginTest(unsaved), { ok: false, message: 'the Distributor is not running' });
  dist.start();
  const tested = dist.loginTest({ ...unsaved, verifyTlsCertificates: false });
  const r = await fake.call('POST', '/v1/login-test');
  assert.deepEqual(r.msg.json, { host: 'news.new.example', port: 119, tls: false, verify_tls: false, username: 'new-user', password: 'new-password' });
  r.send({ cmd: 'reply', reqId: r.msg.reqId, status: 200, body: { ok: true, code: 281 } });
  assert.deepEqual(await tested, { ok: true, message: '', code: 281 });

  fake.replies.set('POST /v1/login-test', { status: 200, body: { ok: false, code: 481, message: 'new-user was rejected' } });
  assert.deepEqual(await dist.loginTest(unsaved), { ok: false, message: '[redacted] was rejected', code: 481 });
  assert.equal(fake.heard.at(-1)!.json.verify_tls, true, 'the saved switch');
  fake.replies.set('POST /v1/login-test', { status: 200, body: { ok: false, message: 'connection refused' } });
  assert.deepEqual(await dist.loginTest(unsaved), { ok: false, message: 'connection refused', code: 0 });
  fake.replies.set('POST /v1/login-test', { status: 400, body: { error: 'provider.port must be in 1..65535' } });
  assert.deepEqual(await dist.loginTest(unsaved), { ok: false, message: 'provider.port must be in 1..65535' });
});

test('a deleted provider: the program starts again without its login, and takes the next one', async () => {
  setProvider();
  const first = await up();
  await fake.call('PUT', '/v1/config');
  configData.healthChecks!.providers = [];
  assert.equal(await dist.configure(), '');
  assert.equal(dist.altmountDoor(), null);
  const second = await fake.waitFor('started');
  assert.notEqual(second.msg.pid, first.msg.pid);
  await fake.waitFor('notices_open');
  assert.equal(await dist.configure(), '');
  assert.equal(fake.heard.filter(m => m.url === '/v1/config').length, 1, 'the new child is told of no provider');
  assert.equal(why(await dist.check({ id: 'a', pieces: ['p'] }).gate), 'stopped');

  setProvider({ host: 'news.next-usenet.example' });
  assert.equal(await dist.configure(), '');
  assert.equal((await fake.call('PUT', '/v1/config')).msg.json.provider.host, 'news.next-usenet.example');
  assert.equal(dist.altmountDoor()!.connections, 12);
});

test('a copy\'s answers: as the program says them, null when it knows no such copy', async () => {
  setProvider();
  await up();
  fake.replies.set('GET /v1/copies/a%2Fb', { status: 200, body: { unanswered: true, late: false, missing: true } });
  assert.deepEqual(await dist.answers('a/b'), { unanswered: true, late: false, missing: true });
  fake.replies.set('GET /v1/copies/a%2Fb', { status: 404, body: { error: 'copy not found' } });
  assert.equal(await dist.answers('a/b'), null);
});

test('health: what the pool says, and null when it does not answer', async () => {
  setProvider();
  await up();
  fake.replies.set('GET /v1/health', { status: 200, body: { configured: true, pool: { plan: 30, open: 4, login_error: 'too many connections' }, copies: 0 } });
  assert.deepEqual(await dist.health(), { configured: true, open: 4, loginError: 'too many connections' });
  fake.replies.set('GET /v1/health', { status: 200, body: { configured: true, pool: { open: 0 } } });
  assert.deepEqual(await dist.health(), { configured: true, open: 0, loginError: '' });
  fake.replies.set('GET /v1/health', { status: 500 });
  assert.equal(await dist.health(), null);
});

test('no log line, error or reason holds a login or the provider\'s host', async () => {
  const provider = setProvider();
  const started = await up();
  const { backends } = (await fake.call('PUT', '/v1/config')).msg.json;
  const all = [provider.host, provider.username, provider.password, ...Object.values(backends).flatMap((l: any) => [l.username, l.password])];
  const leaky = all.join(' ');
  const said = logged(/leaky/);
  started.send({ cmd: 'stderr', text: `pool ready\nleaky ${leaky}\n` });
  await said;

  fake.replies.set('PUT /v1/config', { status: 400, body: { error: `bad ${leaky}` } });
  setProvider({ connections: 3 });
  const refused = dist.refuse('copy-x').then(() => '', (err: Error) => err.message);
  const r = await fake.call('POST', '/v1/copies/copy-x/refuse');
  r.send({ cmd: 'reply', reqId: r.msg.reqId, status: 500, body: { error: `failed ${leaky}` } });
  const check = dist.check({ id: 'copy-err', pieces: ['a'] });
  const c = await fake.check('copy-err');
  c.send({ cmd: 'check_head', reqId: c.msg.reqId, status: 500, body: { error: `upstream ${leaky}` } });
  const verdict = await check.gate;

  const places = {
    configure: await dist.configure(),
    refuse: await refused,
    check: verdict.ok ? '' : verdict.reason,
    log: lines.join('\n'),
  };
  for (const [where, text] of Object.entries(places)) {
    assert.match(text, /\[redacted\]/, where);
    for (const secret of all) assert.ok(!text.includes(secret), `${where} shows a login or the host`);
  }
  assert.ok(lines.includes('🧭 Distributor: pool ready'));
  assert.ok(lines.every(l => l.startsWith('🧭 Distributor: ')), lines.join('\n'));
});
