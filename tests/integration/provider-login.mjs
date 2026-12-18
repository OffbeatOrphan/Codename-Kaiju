// The Usenet provider's login with no username, over HTTP: Save and test
// and Status's provider check both have to show that Codename: Kaiju can read without a login, not just that the server
// greets. Real providers greet anyone and answer 480 ("authentication required") to every read until AUTHINFO; a few
// servers need no login. Then what the settings answer about a saved login: never its password. The real
// Codename: Kaiju server on the UI world, plus two news servers of this suite's own.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-PROVIDER-LOGIN-001',
  boundaries: [
    ...UI_WORLD_BOUNDARIES,
    'A fake news server that needs a login: 480 to every read before AUTHINFO, as real providers answer',
    'A fake news server that needs no login: it answers reads at once',
  ],
  results: [],
};

const LOGIN = { username: 'synthetic-reader', password: 'synthetic-reader-password' };

/** A news server; `needsLogin`: every command but AUTHINFO and QUIT gets 480 until a good login. `heard` lists the
 *  commands it was sent, the password left out. */
async function newsServer({ needsLogin }) {
  const heard = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    sock.write('200 synthetic news ready\r\n');
    let buf = '', user = '', in_ = !needsLogin;
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      const lines = buf.split('\r\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        heard.push(line.startsWith('AUTHINFO PASS') ? 'AUTHINFO PASS' : line);
        if (line.startsWith('AUTHINFO USER ')) { user = line.slice(14); sock.write('381 password required\r\n'); }
        else if (line.startsWith('AUTHINFO PASS ')) {
          in_ = user === LOGIN.username && line.slice(14) === LOGIN.password;
          sock.write(in_ ? '281 welcome\r\n' : '481 Authentication failed\r\n');
        } else if (line.startsWith('QUIT')) sock.end('205 bye\r\n');
        else if (!in_) sock.write('480 Authentication required\r\n');
        else if (line.startsWith('STAT')) sock.write('430 no such article\r\n');
        else sock.write('500 what\r\n');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    host: '127.0.0.1', port: server.address().port, heard,
    async close() { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(() => r())); },
  };
}

// Each check holds whatever the one before it left saved, so a failure doesn't stop the next.
const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

let world, locked, open;
try {
  locked = await newsServer({ needsLogin: true });
  open = await newsServer({ needsLogin: false });
  const noUsername = (s) => ({ host: s.host, port: s.port, useTLS: false, username: '', password: '' });
  world = await createUiWorld({
    root,
    config: { healthChecks: { providers: [{ id: 'kept', name: 'Kept provider', ...noUsername(locked), enabled: true, type: 'pool', connections: 20 }] } },
  });
  const { base } = world;
  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    return { status: r.status, json: await r.json() };
  };
  const save = (body) => api('/api/usenet/provider', { method: 'POST', body: JSON.stringify({ ...body, connections: 20 }) });

  await check('Status: a kept provider with no username, at a server that needs a login, says Login failed, not Connected', async () => {
    const { provider } = (await api('/api/status?fresh=1')).json.connections;
    assert.equal(provider.state, 'Login failed', JSON.stringify(provider));
    assert.match(provider.detail, /username and password/);
  });

  await check('Save and test with no username, at a server that needs a login, is refused in words and saves nothing', async () => {
    const before = locked.heard.length;
    const r = await save(noUsername(locked));
    assert.equal(r.status, 422, JSON.stringify(r.json));
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /needs a login.*username and password/);
    assert.ok(locked.heard.slice(before).some((c) => c.startsWith('STAT')), 'Codename: Kaiju tried a read, not just the greeting');
    const kept = JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).healthChecks.providers;
    assert.deepEqual(kept.map((p) => [p.host, p.port, p.username]), [[locked.host, locked.port, '']], 'nothing new was saved');
  });

  await check('with the username and password, the same server saves', async () => {
    const r = await save({ ...noUsername(locked), ...LOGIN });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.message, 'Connected, 20 connections allowed');
  });

  await check('the old provider addresses are gone: each answers 404 to a signed-in viewer and changes nothing', async () => {
    const before = world.savedProviders();
    const old = '/api/health-check';
    const { id } = before[0];
    const asked = [['GET', '/providers'], ['POST', '/test', { ...noUsername(open) }], ['POST', '/providers', { name: 'Another', host: open.host }],
      ['PUT', `/providers/${id}`, { connections: 5 }], ['POST', '/providers/reorder', { orderedIds: [id] }], ['DELETE', `/providers/${id}`]];
    const answers = [];
    for (const [method, path, body] of asked) {
      const r = await fetch(base + old + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` }, body: body && JSON.stringify(body) });
      answers.push(`${method} ${path.replace(id, ':id')} ${r.status}`);
    }
    assert.deepEqual(answers, asked.map(([method, path]) => `${method} ${path.replace(id, ':id')} 404`));
    assert.deepEqual(world.savedProviders(), before);
  });

  await check('no settings page is told the saved password, nor is a save that keeps it or one that is refused', async () => {
    assert.equal(world.savedProviders()[0].password, LOGIN.password, 'it is saved');
    const said = async (path, init = {}) => {
      const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
      const text = await r.text();
      assert.ok(!text.includes(LOGIN.password), `${init.method ?? 'GET'} ${path} says it`);
      return r.status;
    };
    for (const path of ['/api/usenet/provider', '/api/usenet/altmount', '/api/status?fresh=1', '/api/setup/state', '/api/config', '/api/entry-styles',
      '/api/indexers', '/api/indexers/table', '/api/indexers/failing', '/api/distributor-settings', '/api/profiles', '/api/install/link', '/api/lookups',
      '/api/helper', '/api/version', '/api/auth/status', '/api/auth/recovery']) assert.equal(await said(path), 200, path);
    const post = (body) => said('/api/usenet/provider', { method: 'POST', body: JSON.stringify({ ...noUsername(locked), connections: 20, ...body }) });
    assert.equal(await post({ username: LOGIN.username }), 200, 'a save with no password keeps the saved one');
    assert.equal(await post({ username: LOGIN.username, password: 'not-the-password' }), 422);
    assert.equal(world.savedProviders()[0].password, LOGIN.password, 'still saved');
  });

  await check('a server that needs no login still saves with no username, and Status says Connected', async () => {
    const r = await save(noUsername(open));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.message, 'Connected (the server asked for no login), 20 connections allowed');
    const { provider } = (await api('/api/status?fresh=1')).json.connections;
    assert.deepEqual([provider.state, provider.detail], ['Connected', open.host]);
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop();
  await locked?.close();
  await open?.close();
}
if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
