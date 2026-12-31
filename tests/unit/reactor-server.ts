// The real server (src/server.ts) with the Yamata Reactor, the default Backend, for a test to start: a small program stands in
// for the Reactor (KAIJU_REACTOR_BIN), started and ended by the server as the real one is, and notes each thing it is asked.
// A copy of src/ gives the server a config folder of its own; it reaches nothing but this computer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './redirect-config.ts';

const PROGRAM = `#!${process.execPath}
const fs = require('node:fs'), http = require('node:http');
const note = (what, body) => fs.appendFileSync(process.env.STANDIN_NOTES, JSON.stringify({ what, body }) + '\\n');
const answers = {
  '/v1/config': b => ({ providers: b.providers.length, connections: 7 }),
  '/v1/health': () => ({ configured: true, pool: { plan: 7, open: 0, busy: 0 }, providers: [], playing: false, copies: 0 }),
  '/v1/login-test': () => JSON.parse(process.env.STANDIN_LOGIN),
  '/v1/cache/clear': b => ({ scope: b.scope, freedBytes: 2097152 }),
};
http.createServer((req, res) => {
  let text = '';
  req.on('data', d => { text += d; }).on('end', () => {
    const body = text ? JSON.parse(text) : undefined;
    if (req.url === '/v1/notices') return res.writeHead(200).flushHeaders();
    note(req.url, body);
    const answer = answers[req.url];
    res.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ? answer(body) : { error: 'not found' }));
  });
}).listen(process.argv[process.argv.indexOf('-socket') + 1], () => { note('started'); console.log('ready'); });
process.stdin.resume().on('end', () => { note('stdin closed'); process.exit(0); });
`;
const OFFLINE = `import dns from 'node:dns';
const lookup = dns.lookup;
dns.lookup = (host, ...rest) => (host === 'localhost' ? lookup(host, ...rest) : rest.at(-1)(Object.assign(new Error('offline'), { code: 'ENOTFOUND' })));`;

export const provider = { host: '127.0.0.1', port: 9, useTLS: false, username: 'someone', password: 'synthetic-word', connections: 7 };

/** Starts it with `provider` saved. `login`: what the Reactor answers a login test. `config`: the settings file in place of
 *  that one, null for none; `env`: set for the server too. Always `stop()` it. */
export async function startReactorServer(signal: AbortSignal, login: Record<string, unknown> = { ok: true },
  { config, env = {} }: { config?: Record<string, unknown> | null; env?: Record<string, string> } = {}) {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reactor-server-'));
  const at = (name: string) => path.join(app, name);
  fs.cpSync(path.join(REPO_ROOT, 'src'), at('src'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO_ROOT, f), at(f));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), at('node_modules'));
  fs.writeFileSync(at('reactor.cjs'), PROGRAM, { mode: 0o755 });
  fs.writeFileSync(at('offline.mjs'), OFFLINE);
  fs.writeFileSync(at('notes'), '');
  if (config !== null) {
    fs.mkdirSync(at('config'));
    fs.writeFileSync(at('config/config.json'), JSON.stringify(config ?? { indexers: [], healthChecks: { providers: [{ id: 'p', name: 'P', enabled: true, type: 'pool', ...provider }] } }));
  }

  const free = net.createServer().listen(0, '127.0.0.1');
  await new Promise(r => free.once('listening', r));
  const { port } = free.address() as AddressInfo;
  await new Promise(r => free.close(r));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BACKEND_ID|INDEXER_|HEALTH_CHECK_|ALTMOUNT|KAIJU_|NODE_TEST_CONTEXT|NODE_OPTIONS|BASE_URL)/.test(k)));
  const server = spawn(process.execPath, ['--import', './offline.mjs', '--import', 'tsx', 'src/server.ts'], {
    cwd: app, signal, stdio: ['ignore', 'pipe', 'pipe'],
    // The Go Distributor's program is there too, as in the image: running it would leave its own note.
    env: { ...clean, PORT: String(port), ALTMOUNT_BUILT_IN: 'true', KAIJU_REACTOR_BIN: at('reactor.cjs'), KAIJU_DISTRIBUTOR_BIN: at('reactor.cjs'), STANDIN_NOTES: at('notes'), STANDIN_LOGIN: JSON.stringify(login), ...env },
  });
  const ended = new Promise<number | null>(r => server.once('exit', r));
  server.on('error', () => {}); // the test's time was up
  let log = '';
  for (const out of [server.stdout, server.stderr]) out.on('data', d => { log += d; });
  /** Each whole line: the last one can still be on its way. */
  const notes = () => fs.readFileSync(at('notes'), 'utf8').split('\n').slice(0, -1).map(l => JSON.parse(l) as { what: string; body?: any });
  let token = '';
  /** A call of the settings app's, signed in after `signUp`: its status and its answer. */
  const call = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, said: await r.json() as any };
  };
  const api = async (method: string, url: string, body?: unknown) => {
    const { status, said } = await call(method, url, body);
    assert.equal(status, 200, `${method} ${url}: ${JSON.stringify(said)}`);
    return said;
  };
  return {
    call,
    api,
    notes,
    asked: (what: string) => notes().filter(n => n.what === what).map(n => n.body),
    /** Waits until the Reactor was asked `what` `times` times, for 20 s at most. */
    askedTimes: (what: string, times: number) => new Promise<void>((resolve, reject) => {
      const end = (then: () => void) => { watcher.close(); clearTimeout(limit); then(); };
      const count = () => notes().filter(n => n.what === what).length;
      const look = () => { if (count() >= times) end(resolve); };
      const watcher = fs.watch(at('notes'), look);
      const limit = setTimeout(() => end(() => reject(new Error(`${what} was asked ${count()} of ${times} times\n${log.slice(-3000)}`))), 20_000);
      look();
    }),
    log: () => log,
    /** The settings file as it is now. */
    saved: () => JSON.parse(fs.readFileSync(at('config/config.json'), 'utf8')) as Record<string, any>,
    /** What indexer-state.json keeps of the indexers now. */
    indexerState: () => JSON.parse(fs.readFileSync(at('config/indexer-state.json'), 'utf8')) as Record<string, any>,
    startupCheck: () => JSON.parse(fs.readFileSync(at('config/startup-check.json'), 'utf8')),
    signUp: async () => { token = (await api('POST', '/api/auth/setup', { username: 'viewer', password: 'synthetic-password' })).token; },
    /** Waits for a line of the server's log. */
    says: (line: RegExp) => new Promise<void>((resolve, reject) => {
      const look = () => { if (line.test(log)) resolve(); };
      for (const out of [server.stdout, server.stderr]) out.on('data', look);
      void ended.then(() => reject(new Error(`it ended before it said ${line}\n${log.slice(-3000)}`)));
      look();
    }),
    /** Ends it and removes its folder; gives its last notes. */
    stop: async () => {
      server.kill('SIGTERM');
      await ended;
      const last = notes();
      fs.rmSync(app, { recursive: true, force: true });
      return last;
    },
  };
}
