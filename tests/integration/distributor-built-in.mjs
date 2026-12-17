// The Distributor's start, saves and stop in the real server process (dist/server.js), in a real start's order: Codename: Kaiju
// starts with its config.json kept and before anything listens on AltMount's address. The Distributor's program is the
// stand-in of fake-distributor.mjs and AltMount the stateful fake, so this shows what Codename: Kaiju tells them and when: the
// Distributor first gets its config, then AltMount the Distributor's door and never the provider's login. A provider saved on the
// Usenet page is tested through the Distributor and reaches it at once. SIGTERM ends the program with Codename: Kaiju, within
// 3 s also when it hangs. With no program in the image AltMount gets the provider itself and none of those settings.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createAltmountSetupFake } from './parity/fake-altmount-setup.mjs';
import { FakeDistributor } from './parity/fake-distributor.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-DISTRIBUTOR-BUILT-IN-001', boundaries: ['The real server process (dist/server.js) on its own config.json and users.json',
  'A stand-in for the Distributor\'s program: flags, stdin, stdout and the unix socket as the real one, no NNTP door',
  'Stateful fake AltMount v0.4.0 API on loopback', 'Synthetic provider details'], results: [] };

const servers = [];
const listenOn = async (handler, port = 0) => {
  const s = http.createServer(handler);
  await new Promise(r => s.listen(port, '127.0.0.1', r));
  servers.push(s);
  return s.address().port;
};
const freePort = () => listenOn(() => {}).then(p => { servers.pop().close(); return p; });
const until = async (what, ok, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) if (await ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const configFile = root + '/config/config.json';
const saved = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));

let app, gone, out = '', all = '', kaiju = '';
const startServer = async env => {
  out = '';
  const port = await freePort();
  kaiju = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, [root + '/dist/server.js'], { cwd: root, env: { ...process.env, ALTMOUNT_BUILT_IN: 'true', ALTMOUNT_URL: AM, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const { pid } = app;
  gone = new Promise(r => app.once('exit', (code, signal) => r({ pid, code, signal })));
  const heard = d => { out += d; all += d; };
  app.stdout.on('data', heard);
  app.stderr.on('data', heard);
  await until('the server to listen', () => /is running/.test(out));
};
/** Ends the server as Docker does; how it ended, and how long it took. */
const stopServer = async () => {
  const at = Date.now();
  app.kill('SIGTERM');
  const { code, signal } = await gone;
  app = undefined;
  return { code, signal, ms: Date.now() - at };
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
let token = '';
const call = async (method, path, body) => {
  const r = await fetch(kaiju + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json };
};
const step = async (id, fn) => { await fn(); report.results.push({ id, status: 'pass' }); };

const PROVIDER = { id: 'p1', name: 'Synthetic News', host: 'news.synthetic.invalid', port: 563, useTLS: true, username: 'synthetic-user', password: 'synthetic-pass-1', enabled: true, type: 'pool', connections: 30 };
const program = await FakeDistributor.create();
const am = createAltmountSetupFake();
const amPort = await freePort();
const AM = `http://127.0.0.1:${amPort}`;
const doorOf = ([p, ...more]) => ({ host: p?.host, port: p?.port, tls: p?.tls, max_connections: p?.max_connections, more: more.length });

try {
  fs.writeFileSync(configFile, JSON.stringify({ cacheEnabled: true, cacheTTL: 9000, indexers: [], healthChecks: { providers: [PROVIDER] } }, null, 2));
  program.replies.set('POST /v1/login-test', { status: 200, body: { ok: true, code: 281 } });
  program.replies.set('GET /v1/health', { status: 200, body: { configured: true, pool: { open: 2 } } });
  let first, login;

  await step('a start with a provider kept: the program gets its config, and AltMount, up later, the door once that is taken', async () => {
    program.replies.set('PUT /v1/config', { status: 500, body: { error: 'busy' } });
    await startServer(program.env);
    first = await program.waitFor('started');
    const asked = await program.call('PUT', '/v1/config');
    const { provider, plan_connections, backends } = asked.msg.json;
    assert.deepEqual([provider.host, provider.username, provider.password, plan_connections], [PROVIDER.host, PROVIDER.username, PROVIDER.password, 30]);
    login = backends.altmount;
    await listenOn(am.handler, amPort);
    await until('a pass at AltMount', () => am.requests.includes('GET /api/config'));
    assert.deepEqual(am.state.providers, [], 'AltMount is told of no door before the program has its config');
    program.replies.set('PUT /v1/config', { status: 200, body: { altmount_connections: 12 } });
    await until('AltMount set up', () => /AltMount is set up/.test(out));
    assert.deepEqual(doorOf(am.state.providers), { host: 'codename-kaiju', port: 1190, tls: false, max_connections: 12, more: 0 });
    assert.deepEqual([am.state.providers[0].username, am.state.providers[0].password], [login.username, login.password]);
    assert.equal(am.state.stremio.enabled, true);
    assert.equal(am.state.import.stream_headroom_connections, 0);
    assert.deepEqual(saved().distributor.altmountLogin, login);
  });

  await step('a provider saved on the Usenet page is tested and taken by the Distributor; Status asks it', async () => {
    token = (await call('POST', '/api/auth/setup', { username: 'synthetic', password: 'synthetic-login' })).json.token;
    program.replies.set('PUT /v1/config', { status: 200, body: { altmount_connections: 16 } });
    const r = await call('POST', '/api/usenet/provider', { host: 'news2.synthetic.invalid', port: 563, useTLS: true, username: 'synthetic-user', password: 'synthetic-pass-2', connections: 40 });
    assert.deepEqual([r.status, r.json.ok, r.json.warning], [200, true, undefined], JSON.stringify(r.json));
    const heard = url => program.heard.filter(m => m.url === url).at(-1).json;
    const tested = heard('/v1/login-test'), config = heard('/v1/config');
    assert.deepEqual([tested.host, tested.password], ['news2.synthetic.invalid', 'synthetic-pass-2']);
    assert.deepEqual([config.provider.host, config.provider.password, config.plan_connections], ['news2.synthetic.invalid', 'synthetic-pass-2', 40]);
    assert.deepEqual(config.backends.altmount, login, 'AltMount\'s login stays');
    assert.equal(am.state.providers[0].max_connections, 16, 'AltMount has its new share when the save answers');
    const { provider } = (await call('GET', '/api/status?fresh=1')).json.connections;
    assert.deepEqual([provider.tone, provider.detail], ['ok', 'news2.synthetic.invalid']);

    program.replies.set('PUT /v1/config', { status: 400, body: { error: 'the plan is out of range' } });
    const refused = await call('POST', '/api/usenet/provider', { host: 'news2.synthetic.invalid', port: 563, useTLS: true, username: 'synthetic-user', password: 'synthetic-pass-2', connections: 41 });
    assert.match(refused.json.warning, /the Distributor didn't take it: the plan is out of range/);
    program.replies.set('PUT /v1/config', { status: 200, body: { altmount_connections: 16 } });
  });

  await step('a changed connection share reaches the program and AltMount at once, and so does a reset', async () => {
    const share = async (method, body, connections) => {
      program.replies.set('PUT /v1/config', { status: 200, body: { altmount_connections: connections } });
      const r = await call(method, '/api/distributor-settings', body);
      assert.deepEqual([r.status, r.json.warning], [200, undefined], JSON.stringify(r.json));
      assert.deepEqual([am.state.providers[0].max_connections, am.state.providers[0].password], [connections, login.password]);
      return program.heard.filter(m => m.url === '/v1/config').at(-1).json.settings;
    };
    assert.deepEqual(await share('PUT', { altmount_share_pct: 30 }, 12), { altmount_share_pct: 30 });
    assert.deepEqual(await share('DELETE', undefined, 16), {});
  });

  await step('SIGTERM ends the program with Codename: Kaiju and takes its socket folder', async () => {
    const { code } = await stopServer();
    assert.equal(code, 0);
    await program.waitFor('stdin_closed', m => m.pid === first.msg.pid);
    await until('the program to end', () => !alive(first.msg.pid), 5_000);
    assert.equal(fs.existsSync(path.dirname(first.msg.socketPath)), false);
  });

  await step('a restart with everything kept changes nothing in AltMount, and a program that hangs at the stop holds it 3 s at most', async () => {
    const before = am.mutations.length;
    await startServer(program.env);
    const second = await program.waitFor('started');
    await until('AltMount looked at', () => /AltMount is set up/.test(out));
    assert.deepEqual(am.mutations.slice(before), []);
    process.kill(second.msg.pid, 'SIGSTOP');
    const { code, ms } = await stopServer();
    assert.equal(code, 0);
    assert.ok(ms < 4_000, `the stop took ${ms} ms`);
    await until('the program to end', () => !alive(second.msg.pid), 5_000);
  });

  await step('with no program in the image AltMount gets the provider itself, as without the Distributor', async () => {
    const before = am.mutations.length;
    await startServer({});
    await until('AltMount set up', () => /AltMount is set up/.test(out));
    assert.deepEqual(am.mutations.slice(before), [`PUT /api/providers/${am.state.providers[0].id}`], 'the provider alone');
    assert.equal(doorOf(am.state.providers).host, 'news2.synthetic.invalid');
    assert.equal(am.state.providers[0].password, 'synthetic-pass-2');
    assert.equal((await stopServer()).code, 0);
  });

  await step('no log line of the Distributor, or of AltMount\'s set-up with it, holds a login or the provider\'s host', async () => {
    const lines = all.split('\n').filter(l => /Distributor/.test(l));
    assert.ok(lines.length > 0);
    for (const secret of ['synthetic-user', 'synthetic-pass', 'synthetic.invalid', login.username, login.password]) {
      assert.deepEqual(lines.filter(l => l.includes(secret)), []);
    }
  });
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: out.slice(-4000) });
} finally {
  app?.kill('SIGKILL');
  servers.forEach(s => s.close());
  await program.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
