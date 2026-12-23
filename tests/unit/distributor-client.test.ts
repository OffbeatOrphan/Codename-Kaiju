// The Yamata Reactor's program as the app runs it (src/distributor/): a child process that is started again when it stops,
// its socket folder, its calls' time limit, and what the Backend sends or hears again. Against a real child that only says
// `ready`, or a stand-in control socket. Every wait is for something that happened; the app's own waits run on fake time.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/distributor-client.test.ts
import { test as nodeTest, afterEach, beforeEach, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createKaijuBackend, type KaijuBackend } from '../../src/backends/index.ts';
import { socketCall } from '../../src/distributor/ipc.ts';
import { createProgram, type Program } from '../../src/distributor/program.ts';
import type { DistributorNotice } from '../../src/distributor/types.ts';
import type { UsenetProvider } from '../../src/types.ts';
import { until } from './stand-in-reactor.ts';

/** A test that waits for something that never comes fails, instead of holding the whole run. */
const test = (name: string, fn: (t: TestContext) => Promise<void>) => nodeTest(name, { timeout: 20_000 }, fn);
/** Lets what is already under way on this machine finish: nothing is waited for by the clock. */
const aFewTurns = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

let dir: string;
let lines: string[];
const ends: (() => unknown)[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-program-'));
  lines = [];
});
afterEach(async () => {
  mock.timers.reset();
  for (const end of ends.splice(0).reverse()) await end();
  mock.restoreAll();
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- The child process ---

/** A child that makes a file where its socket would be and says `ready`, unless it is to hang. It ends when its stdin
 *  closes, and fails by itself, as in a crash, once a file named crash lies beside its socket. */
const CHILD = `
const fs = require('node:fs'), path = require('node:path');
const [socketPath, hung] = process.argv.slice(1);
fs.writeFileSync(socketPath, '');
if (hung !== 'hung') process.stdout.write('ready\\n');
process.stdin.resume().on('end', () => process.exit(0));
setInterval(() => { if (fs.existsSync(path.join(path.dirname(socketPath), 'crash'))) process.exit(1); }, 5);`;

function childProgram() {
  const seen = { starts: [] as string[], ready: [] as string[], gone: 0, hung: false };
  const program: Program = createProgram({
    command: socketPath => {
      seen.starts.push(socketPath);
      return [process.execPath, ['-e', CHILD, socketPath, seen.hung ? 'hung' : 'ready']];
    },
    log: line => lines.push(line),
    onReady: socketPath => seen.ready.push(socketPath),
    onGone: () => { seen.gone++; },
  });
  ends.push(() => program.stop());
  return { program, seen };
}
type Seen = ReturnType<typeof childProgram>['seen'];

const readyTimes = (seen: Seen, n: number) => until(() => seen.ready.length === n, `ready ${n} times`);

/** Has the child that is ready now fail, and waits until the app has seen it. */
async function crash(seen: Seen) {
  const gone = seen.gone + 1;
  fs.writeFileSync(path.join(path.dirname(seen.ready.at(-1)!), 'crash'), '');
  await until(() => seen.gone === gone, 'the crash is seen');
}

test('a start: a socket folder only this user can open, then ready; a second start changes nothing', async () => {
  const { program, seen } = childProgram();
  program.start();
  program.start();
  await readyTimes(seen, 1);
  assert.deepEqual(seen.ready, seen.starts);
  assert.equal(fs.statSync(path.dirname(seen.starts[0])).mode & 0o777, 0o700);
  assert.deepEqual(lines, ['ready']);
});

test('a child that is not ready in 10 s is ended and started again', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { program, seen } = childProgram();
  seen.hung = true;
  program.start();
  seen.hung = false;
  mock.timers.tick(9_999);
  await aFewTurns();
  assert.deepEqual(lines, [], 'not before 10 s');
  mock.timers.tick(1);
  await until(() => seen.gone === 1, 'it was ended');
  assert.equal(lines[0], 'not ready in 10 s, ending it');
  mock.timers.tick(0);
  await readyTimes(seen, 1);
  assert.equal(seen.starts.length, 2);
  assert.notEqual(seen.starts[1], seen.starts[0], 'a socket path no other child had');
});

test('the waits before a restart: none, 1, 2, 4, 8, then 10 s each, and none again after a minute up', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const { program, seen } = childProgram();
  program.start();
  await readyTimes(seen, 1);
  for (const wait of [0, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000]) {
    await crash(seen);
    const before = seen.starts.length;
    if (wait > 0) {
      mock.timers.tick(wait - 1);
      assert.equal(seen.starts.length, before, `not before ${wait} ms`);
    }
    mock.timers.tick(wait > 0 ? 1 : 0);
    assert.equal(seen.starts.length, before + 1, `after ${wait} ms`);
    await readyTimes(seen, before + 1);
  }
  assert.ok(lines.includes('exited with code 1'));
  mock.timers.tick(60_000);
  await crash(seen);
  const before = seen.starts.length;
  mock.timers.tick(0);
  assert.equal(seen.starts.length, before + 1, 'at once again');
});

test('stop: stdin closes and the child ends by itself, its socket folder goes, and nothing is started again', async () => {
  const { program, seen } = childProgram();
  program.start();
  await readyTimes(seen, 1);
  mock.timers.enable({ apis: ['setTimeout'] });
  await program.stop(); // on held time: closing stdin was enough
  await until(() => !fs.existsSync(path.dirname(seen.starts[0])), 'the folder is gone');
  mock.timers.tick(60_000);
  await aFewTurns();
  assert.equal(seen.starts.length, 1);
  assert.equal(seen.gone, 0, 'a stop is no crash');
  assert.equal(program.running, false);
});

test('a start while the last child is still ending waits for its end, and works', async () => {
  const { program, seen } = childProgram();
  program.start();
  await readyTimes(seen, 1);
  const stopped = program.stop();
  program.start();
  assert.equal(seen.starts.length, 1, 'the catalog and the cache folder are the first one\'s until it ends');
  await stopped;
  await readyTimes(seen, 2);
  assert.ok(fs.existsSync(seen.starts[1]), 'the first one\'s end took only its own folder');
});

test('the socket folder goes with Codename: Kaiju, also when nothing stops the program first', async () => {
  const app = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    const { createProgram } = await import('./src/distributor/program.ts');
    createProgram({
      command: s => [process.execPath, ['-e', ${JSON.stringify(CHILD)}, s, 'ready']],
      log() {}, onGone() {}, onReady: s => console.log(s),
    }).start();
    process.stdin.once('data', () => process.exit(0));`,
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  const [said] = await once(app.stdout, 'data') as [Buffer];
  const socketPath = said.toString().trim();
  assert.ok(fs.existsSync(socketPath));
  app.stdin.write('end\n');
  await once(app, 'exit');
  assert.equal(fs.existsSync(path.dirname(socketPath)), false);
});

// --- The control socket ---

/** A control socket: how it answers a config, whether the notices stay open, and what it heard. */
async function standIn() {
  const socketPath = path.join(dir, 'control.sock');
  const state = {
    config: { status: 200, body: { providers: 1, connections: 20 } } as { status: number; body: unknown } | 'never',
    keepNotices: true,
  };
  const configs: Record<string, any>[] = [];
  let noticesAsked = 0;
  const open = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/notices') {
        noticesAsked++;
        res.writeHead(200);
        if (!state.keepNotices) { res.end(); return; }
        res.flushHeaders();
        open.add(res);
        return;
      }
      configs.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (state.config === 'never') return;
      res.writeHead(state.config.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.config.body));
    });
  });
  await new Promise<void>(r => server.listen(socketPath, r));
  ends.push(() => { server.closeAllConnections(); server.close(); });
  return {
    socketPath, state, configs,
    noticesAsked: () => noticesAsked,
    listening: () => open.size > 0,
    write: (text: string) => { for (const res of open) res.write(text); },
  };
}

const PROVIDER: UsenetProvider = {
  id: 'prov-1', name: 'Example Usenet', host: 'news.secret-usenet.example', port: 563, useTLS: true,
  username: 'usenet-secret-user', password: 'usenet-secret-password', enabled: true, type: 'pool', connections: 30,
};

function backendOn(socketPath: string): KaijuBackend {
  mock.method(console, 'log', (line: unknown) => { lines.push(String(line)); });
  const backend = createKaijuBackend({ socketPath, getProviders: () => [PROVIDER], getVerifyTls: () => true, getSettings: () => ({}) });
  ends.push(() => backend.stop());
  return backend;
}

test('a call that gets no answer fails after 5 s, not before', async () => {
  const fake = await standIn();
  fake.state.config = 'never';
  mock.timers.enable({ apis: ['setTimeout'] });
  let failed = '';
  const call = socketCall(fake.socketPath, 'POST', '/v1/config', {}).catch((e: Error) => { failed = e.message; });
  await until(() => fake.configs.length === 1, 'the call arrives');
  mock.timers.tick(4_999);
  await aFewTurns();
  assert.equal(failed, '');
  mock.timers.tick(1);
  await call;
  assert.equal(failed, 'the Yamata Reactor did not answer in time');
});

test('a config that fails is sent again with a growing wait, and said once; one the program refuses is not sent again', async () => {
  const fake = await standIn();
  mock.timers.enable({ apis: ['setTimeout'] });
  const backend = backendOn(fake.socketPath);
  // Each wait starts when the answer is taken in: that is when the app's timer for it is set.
  const waits: number[] = [];
  const setTimer = globalThis.setTimeout;
  mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== undefined && ms >= 1_000 && ms % 1_000 === 0 && ms !== 5_000) waits.push(ms);
    return (setTimer as (...a: unknown[]) => NodeJS.Timeout)(fn, ms, ...rest);
  });
  fake.state.config = { status: 500, body: { error: 'not now' } };
  assert.equal(await backend.configure(), 'not now');
  const want = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
  for (const [i, wait] of want.entries()) {
    await until(() => waits.length === i + 1, `wait ${i + 1} is set`);
    assert.equal(waits[i], wait);
    mock.timers.tick(wait - 1);
    await aFewTurns();
    assert.equal(fake.configs.length, i + 1, `not before ${wait} ms`);
    mock.timers.tick(1);
    await until(() => fake.configs.length === i + 2, `sent again after ${wait} ms`);
  }
  await until(() => waits.length === want.length + 1, 'the last answer is taken in');
  assert.equal(lines.filter(l => /config failed/.test(l)).length, 1);

  fake.state.config = { status: 400, body: { error: 'a number is out of range' } };
  mock.timers.tick(30_000);
  await until(() => lines.some(l => /a number is out of range/.test(l)), 'the refusal is said');
  const before = fake.configs.length;
  mock.timers.tick(60_000);
  await aFewTurns();
  assert.equal(fake.configs.length, before);
});

test('no error or log line holds a login or the provider\'s host', async () => {
  const fake = await standIn();
  const backend = backendOn(fake.socketPath);
  fake.state.config = { status: 400, body: { error: `${PROVIDER.username}:${PROVIDER.password} at ${PROVIDER.host} was refused` } };
  assert.equal(await backend.configure(), '[redacted]:[redacted] at [redacted] was refused');
  assert.equal(fake.configs[0].providers[0].password, PROVIDER.password, 'the program itself gets it');
  assert.doesNotMatch(lines.join('\n'), /secret/);
  assert.match(lines.join('\n'), /🧭 Distributor: config failed: \[redacted\]/);
});

test('a hole at the first or the last piece is passed on, and a notice without its counts in numbers is not', async () => {
  const fake = await standIn();
  const backend = backendOn(fake.socketPath);
  const heard: DistributorNotice[] = [];
  backend.onNotice(n => { heard.push(n); });
  await until(fake.listening, 'the app listens');
  const first = { type: 'hole', copy: 'c', missing: 1, at: 0, of: 100 };
  const last = { type: 'big_hole', copy: 'last', missing: 5, at: 99, of: 100 };
  const invalid = [
    { ...first, of: undefined }, { ...first, of: null }, { ...first, at: '0' }, { ...first, missing: undefined },
    { ...first, copy: 7 }, { ...first, type: 'small_hole' },
  ];
  fake.write([first, ...invalid, last].map(n => `${JSON.stringify(n)}\n`).join(''));
  await until(() => heard.some(n => n.copy === 'last'), 'the last notice');
  assert.deepEqual(heard, [first, last]);
});

test('notices that keep ending are asked for again with a growing wait, and said once', async () => {
  const fake = await standIn();
  fake.state.keepNotices = false;
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const backend = backendOn(fake.socketPath);
  const waits: number[] = [];
  const setTimer = globalThis.setTimeout;
  mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number, ...rest: unknown[]) => {
    waits.push(ms ?? 0);
    return (setTimer as (...a: unknown[]) => NodeJS.Timeout)(fn, ms, ...rest);
  });
  backend.start();
  for (const [i, wait] of [250, 500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000].entries()) {
    await until(() => waits.length === i + 1, `wait ${i + 1} is set`);
    assert.equal(waits[i], wait);
    mock.timers.tick(wait - 1);
    await aFewTurns();
    assert.equal(fake.noticesAsked(), i + 1, `not before ${wait} ms`);
    mock.timers.tick(1);
    await until(() => fake.noticesAsked() === i + 2, `asked again after ${wait} ms`);
  }
  assert.equal(lines.filter(l => /the notices ended/.test(l)).length, 1);
});
