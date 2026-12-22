// AltMount built in: with ALTMOUNT_BUILT_IN on, Codename: Kaiju sets its AltMount up through AltMount's API.
// First start registers AltMount's one user with a generated password Codename: Kaiju keeps, keeps the user's API key,
// switches the Stremio integration on, and writes the Usenet provider once Codename: Kaiju has one; a second start changes
// nothing; a provider change, through the route the settings app saves with or made while Codename: Kaiju was stopped,
// reaches AltMount. In a real start's order: Codename: Kaiju starts before anything listens on AltMount's address (compose starts
// both at once). Without the switch Codename: Kaiju never calls AltMount's setup routes (an AltMount of one's own).
// The real server process (dist/server.js) on its own config; AltMount is a stateful fake on loopback, and so are the
// two news servers a saved provider's login is tested at: one speaks TLS (a throwaway certificate), one does not.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { createAltmountSetupFake } from './parity/fake-altmount-setup.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-ALTMOUNT-BUILT-IN-001', boundaries: ['The real server process (dist/server.js) on its own config.json and users.json',
  'Stateful fake AltMount v0.4.0 API (users, Stremio switch, providers) on loopback', 'Two fake news servers on loopback that check the login, one over TLS with a self-signed certificate', 'Synthetic provider details'], results: [] };

const servers = [];
const listenOn = async (handler, port = 0) => {
  const s = http.createServer(handler);
  await new Promise(r => s.listen(port, '127.0.0.1', r));
  servers.push(s);
  return s.address().port;
};
/** A news server on loopback that takes only `login`; over TLS when given a `certificate`. Resolves to its port. */
const newsServer = async (login, certificate) => {
  const talk = sock => {
    let buf = '', user = '';
    sock.on('error', () => {});
    sock.write('200 synthetic news ready\r\n');
    sock.on('data', d => {
      buf += d.toString('latin1');
      const lines = buf.split('\r\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('AUTHINFO USER ')) { user = line.slice(14); sock.write('381 password required\r\n'); }
        else if (line.startsWith('AUTHINFO PASS ')) sock.write(user === login.username && line.slice(14) === login.password ? '281 welcome\r\n' : '481 Authentication failed\r\n');
        else if (line.startsWith('QUIT')) sock.end('205 bye\r\n');
        else sock.write('480 Authentication required\r\n');
      }
    });
  };
  const s = certificate ? tls.createServer(certificate, talk) : net.createServer(talk);
  s.on('tlsClientError', () => {});
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return s.address().port;
};
const freePort = () => listenOn(() => {}).then(p => { servers.pop().close(); return p; });
const until = async (what, ok, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) if (await ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const configFile = root + '/config/config.json';
const saved = () => { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return null; } };

let app, out = '', kaiju = '';
const startServer = async env => {
  out = '';
  const port = await freePort();
  kaiju = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, [root + '/dist/server.js'], { cwd: root, env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', d => { out += d; });
  app.stderr.on('data', d => { out += d; });
  await until('the server to listen', () => /is running/.test(out));
};
const stopServer = async () => {
  if (!app) return;
  const gone = new Promise(r => app.once('exit', r));
  app.kill('SIGKILL');
  await gone;
  app = undefined;
};
let token = '';
const call = async (method, path, body) => {
  const r = await fetch(kaiju + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json };
};
const step = async (id, fn) => { await fn(); report.results.push({ id, status: 'pass' }); };

const FIRST_LOGIN = { username: 'synthetic-user', password: 'synthetic-pass-1' };
const CHANGED_LOGIN = { username: 'synthetic-user', password: 'synthetic-pass-2' };

try {
  fs.writeFileSync(configFile, JSON.stringify({ cacheEnabled: true, cacheTTL: 9000, indexers: [] }, null, 2));
  const amPort = await freePort();
  const AM = `http://127.0.0.1:${amPort}`;
  const fake = createAltmountSetupFake();

  await step('without ALTMOUNT_BUILT_IN, Codename: Kaiju never calls AltMount', async () => {
    const quiet = createAltmountSetupFake();
    const quietPort = await listenOn(quiet.handler);
    await startServer({ ALTMOUNT_URL: `http://127.0.0.1:${quietPort}` });
    await new Promise(r => setTimeout(r, 3000));
    assert.deepEqual(quiet.requests, []);
    assert.equal(saved().altmountBuiltIn, undefined);
    await stopServer();
  });

  await step('first start, AltMount up after Codename: Kaiju; one user, its key kept, Stremio on, Codename: Kaiju reports AltMount connected', async () => {
    await startServer({ ALTMOUNT_BUILT_IN: 'true', ALTMOUNT_URL: AM });
    await new Promise(r => setTimeout(r, 1500)); // Codename: Kaiju's first tries meet nothing
    await listenOn(fake.handler, amPort);
    await until('AltMount set up', () => fake.state.stremio.enabled && saved()?.altmountApiKey);
    assert.equal(fake.state.users.length, 1);
    const [user] = fake.state.users;
    assert.equal(saved().altmountApiKey, user.api_key, 'Codename: Kaiju keeps the key AltMount made');
    assert.ok(user.password.length >= 12);
    assert.equal(saved().altmountBuiltIn.password, user.password, 'Codename: Kaiju keeps the password it made');
    assert.deepEqual(fake.state.providers, [], 'no provider yet: Codename: Kaiju has none');
    token = (await call('POST', '/api/auth/setup', { username: 'synthetic', password: 'synthetic-login' })).json.token;
    const test = await call('GET', '/api/usenet/altmount');
    assert.equal(test.status, 200, JSON.stringify(test.json));
    assert.deepEqual([test.json.ok, test.json.state], [true, 'Connected, built in'], JSON.stringify(test.json));
  });

  await step('adding the provider in Codename: Kaiju writes it to AltMount', async () => {
    const pem = name => fs.readFileSync(`${root}/fixtures/self-signed-${name}.pem`);
    const port = await newsServer(FIRST_LOGIN, { key: pem('key'), cert: pem('cert') });
    const r = await call('POST', '/api/usenet/provider', { host: '127.0.0.1', port, useTLS: true, ...FIRST_LOGIN, connections: 30, verifyTlsCertificates: false });
    assert.deepEqual([r.status, r.json.warning], [200, undefined], JSON.stringify(r.json));
    assert.equal(fake.state.providers.length, 1);
    const p = fake.state.providers[0];
    assert.deepEqual({ host: p.host, port: p.port, username: p.username, password: p.password, tls: p.tls, enabled: p.enabled, is_backup_provider: p.is_backup_provider },
      { host: '127.0.0.1', port, username: 'synthetic-user', password: 'synthetic-pass-1', tls: true, enabled: true, is_backup_provider: false });
    // Connection caps: Codename: Kaiju's checks may hold 8 of the plan's connections, so AltMount gets the rest.
    assert.equal(p.max_connections, 22, 'a plan of 30 less the 8 Codename: Kaiju\'s checks may hold');
  });

  await step('a second start changes nothing in AltMount', async () => {
    await stopServer();
    const before = fake.mutations.length;
    const requestsBefore = fake.requests.length;
    await startServer({ ALTMOUNT_BUILT_IN: 'true', ALTMOUNT_URL: AM });
    await until('Codename: Kaiju to look at AltMount', () => fake.requests.slice(requestsBefore).includes('GET /api/config'));
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual(fake.mutations.slice(before), []);
    assert.equal(fake.state.users.length, 1);
    assert.equal(fake.state.providers.length, 1);
    assert.match(out, /AltMount is set up/);
  });

  await step('changing the provider in Codename: Kaiju updates the same provider in AltMount', async () => {
    token = (await call('POST', '/api/auth/login', { username: 'synthetic', password: 'synthetic-login' })).json.token;
    const { id } = saved().healthChecks.providers[0];
    const port = await newsServer(CHANGED_LOGIN);
    const r = await call('POST', '/api/usenet/provider', { host: '127.0.0.1', port, useTLS: false, ...CHANGED_LOGIN, connections: 30 });
    assert.deepEqual([r.status, r.json.warning], [200, undefined], JSON.stringify(r.json));
    assert.deepEqual(saved().healthChecks.providers.map(x => x.id), [id], 'the same provider, changed in place');
    assert.equal(fake.state.providers.length, 1);
    const p = fake.state.providers[0];
    assert.deepEqual([p.password, p.port, p.tls], ['synthetic-pass-2', port, false]);
  });

  await step('a provider changed while Codename: Kaiju was stopped reaches AltMount at the next start', async () => {
    await stopServer();
    const cfg = saved();
    cfg.healthChecks.providers[0].host = 'news2.synthetic.invalid';
    delete cfg.healthChecks.providers[0].connections; // an older config's provider names no plan; the Usenet form shows 20 for it
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    await startServer({ ALTMOUNT_BUILT_IN: 'true', ALTMOUNT_URL: AM });
    await until('the new host in AltMount', () => fake.state.providers[0]?.host === 'news2.synthetic.invalid');
    assert.equal(fake.state.providers[0].max_connections, 12, 'a plan of 20 less the 8 Codename: Kaiju\'s checks may hold');
    assert.equal(fake.state.providers.length, 1);
    assert.equal(fake.state.users.length, 1);
  });

  const restartWith = async (change) => {
    await stopServer();
    const cfg = saved();
    change(cfg);
    fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    await startServer({ ALTMOUNT_BUILT_IN: 'true', ALTMOUNT_URL: AM });
    token = (await call('POST', '/api/auth/login', { username: 'synthetic', password: 'synthetic-login' })).json.token;
  };

  await step('a first provider with no address is passed over as the Usenet page passes it over: AltMount and Status get the one the page shows', async () => {
    await restartWith((cfg) => {
      cfg.healthChecks.providers[0].host = 'news3.synthetic.invalid';
      cfg.healthChecks.providers.unshift({ id: 'no-address', name: 'Entry with no address', host: '', port: 563, useTLS: true,
        username: '', password: '', enabled: true, type: 'pool' });
    });
    assert.equal((await call('GET', '/api/usenet/provider')).json.provider.host, 'news3.synthetic.invalid', 'the Usenet page shows the one with an address');
    await until('the same provider in AltMount', () => fake.state.providers[0]?.host === 'news3.synthetic.invalid', 15_000);
    assert.equal(fake.state.providers.length, 1);
    const status = (await call('GET', '/api/status?fresh=1')).json.connections.provider;
    assert.notEqual(status.state, 'Not set up', JSON.stringify(status));
    assert.match(status.detail, /^news3\.synthetic\.invalid: /, 'Status checks the same provider');
  });

  // Codename: Kaiju's own check cap is fixed at 8: an old config's cap of 5 is not it.
  await step('AltMount gets the plan less Codename: Kaiju\'s own check cap, an old config\'s cap aside, and at least one', async () => {
    await restartWith((cfg) => {
      cfg.healthChecks.maxTotalConnections = 5;
      cfg.healthChecks.providers.find((p) => p.host === 'news3.synthetic.invalid').connections = 40;
    });
    await until('AltMount to hold 32', () => fake.state.providers[0]?.max_connections === 32, 15_000);
    await restartWith((cfg) => { cfg.healthChecks.providers.find((p) => p.host === 'news3.synthetic.invalid').connections = 5; });
    await until('AltMount to hold 1', () => fake.state.providers[0]?.max_connections === 1, 15_000);
  });
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: out.slice(-4000) });
} finally {
  app?.kill('SIGKILL');
  servers.forEach(s => s.close());
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
