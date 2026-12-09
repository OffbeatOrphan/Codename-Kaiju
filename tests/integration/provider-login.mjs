// The Usenet provider's login with no username, over HTTP: Save and test
// and Status's provider check both have to show that Codename: Kaiju can read without a login, not just that the server
// greets. Real providers greet anyone and answer 480 ("authentication required") to every read until AUTHINFO; a few
// servers need no login. The real Codename: Kaiju server on the UI world, plus two news servers of this suite's own.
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
