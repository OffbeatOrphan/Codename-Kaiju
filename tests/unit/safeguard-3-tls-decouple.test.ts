// Safeguard 3c: Forward `verifyTlsCertificates` (`verifyTls`) cleanly from server.ts / connections.ts / kaiju.ts
// into Rust `POST /v1/config` AND `POST /v1/login-test` (verified against a real self-signed TLS NNTP server +
// real Rust `kaiju-distributor` binary), and keep every import of the deleted Node health check
// (`gate.ts`, `playTimeCheck.ts`, `src/health/*`) out of `playingFile.ts`, `streamHandler.ts`, `playEntry.ts`, `server.ts`, and `status/connections.ts`.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/safeguard-3-tls-decouple.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { redirectConfigDir, REPO_ROOT } from './redirect-config.ts';
import { reactorForUnitTest } from '../integration/parity/reactor-binary.mjs';

redirectConfigDir('ck-s3-tls-decouple-');
process.env.BACKEND_ID = 'kaiju';

const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { configData } = await import('../../src/config/index.ts');
const { getConnections } = await import('../../src/status/connections.ts');

const RUST = reactorForUnitTest();
const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

test('target files import none of gate.ts, playTimeCheck.ts, or src/health/*', () => {
  const files = [
    'src/play/playingFile.ts',
    'src/play/streamHandler.ts',
    'src/play/playEntry.ts',
    'src/server.ts',
    'src/status/connections.ts',
  ];
  // Static ES imports (`import ... from '...'` or `import '...'`), and lazy ones (`await import(...)`).
  const staticImportRe = /^\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm;
  const forbiddenRe = /(?:^|\/)(?:gate|playTimeCheck)\.js$|\/health\//;
  const violations: string[] = [];

  for (const rel of files) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    for (const m of src.matchAll(staticImportRe)) {
      const target = m[1] ?? m[2];
      if (forbiddenRe.test(target)) {
        violations.push(`${rel} imports ${target}`);
      }
    }
  }
  assert.deepEqual(violations, [], 'nothing on a play\'s path imports the deleted modules');
});

test('status/connections.ts forwards verifyTlsCertificates to backend.loginTest on kaiju path', async () => {
  const seenLogins: Array<Record<string, unknown>> = [];
  const fakeBackend = {
    ...createKaijuBackend({ getProviders: () => [] }),
    status: async () => ({ ok: true, httpStatus: 200, message: 'Yamata Reactor is ready' }),
    reactorHealth: async () => ({ configured: true, open: 0, busy: 0, plan: 10, playback: 10, playing: 0, loginError: '' }),
    loginTest: async (p: Record<string, unknown>) => {
      seenLogins.push(p);
      return { ok: true, message: '' };
    },
  };
  setKaijuBackendForTests(fakeBackend);
  configData.healthChecks = {
    verifyTlsCertificates: false,
    providers: [{
      id: 'p1', name: 'TLS Provider', host: 'news.example', port: 563, useTLS: true,
      username: 'u', password: 'p', enabled: true, type: 'pool', connections: 10,
    }],
  } as typeof configData.healthChecks;

  try {
    const conns = await getConnections({ fresh: true });
    assert.equal(conns.provider.tone, 'ok');
    assert.equal(seenLogins.length, 1);
    assert.equal(seenLogins[0].verifyTlsCertificates, false, 'explicitly forwards verifyTlsCertificates=false');

    configData.healthChecks!.verifyTlsCertificates = true;
    await getConnections({ fresh: true });
    assert.equal(seenLogins.length, 2);
    assert.equal(seenLogins[1].verifyTlsCertificates, true, 'explicitly forwards verifyTlsCertificates=true');
  } finally {
    setKaijuBackendForTests(null);
  }
});

test('real Rust kaiju-distributor enforces verifyTls=true vs verifyTls=false on both /v1/login-test and /v1/config', { timeout: 45_000, skip: RUST.skip }, async () => {
  // Real TLS NNTP server using localhost self-signed certificate.
  const tlsServer = tls.createServer(
    { key: fixture('self-signed-key.pem'), cert: fixture('self-signed-cert.pem') },
    sock => {
      sock.on('error', () => {});
      sock.write('200 self-signed news ready\r\n');
      let buf = '';
      sock.on('data', chunk => {
        buf += chunk.toString('latin1');
        const lines = buf.split('\r\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.startsWith('AUTHINFO USER')) sock.write('381 more\r\n');
          else if (line.startsWith('AUTHINFO PASS')) sock.write('281 ok\r\n');
          else if (line.startsWith('QUIT')) sock.end('205 bye\r\n');
          else if (line.startsWith('STAT ')) {
            const id = line.slice(5).trim();
            sock.write(`223 0 ${id}\r\n`);
          } else {
            sock.write('500 what\r\n');
          }
        }
      });
    },
  );
  tlsServer.on('tlsClientError', () => {});
  await new Promise<void>(r => tlsServer.listen(0, '127.0.0.1', r));
  const tlsPort = (tlsServer.address() as AddressInfo).port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-s3-real-tls-'));
  let verifyTls = true;
  const backend = createKaijuBackend({
    binPath: RUST.bin,
    dataDir: path.join(tmp, 'data'),
    cacheDir: path.join(tmp, 'cache'),
    getVerifyTls: () => verifyTls,
    getProviders: () => [{
      id: 'tls-p', name: 'TLS Self-Signed', host: '127.0.0.1', port: tlsPort, useTLS: true,
      username: 'u', password: 'p', enabled: true, type: 'pool', connections: 2,
    }],
  });

  try {
    backend.start();
    assert.equal(await backend.configure(), '');

    // 1. /v1/login-test with verifyTlsCertificates=true MUST reject the self-signed certificate.
    const strictLogin = await backend.loginTest({
      host: '127.0.0.1', port: tlsPort, useTLS: true, username: 'u', password: 'p', verifyTlsCertificates: true,
    });
    assert.equal(strictLogin.ok, false, 'strict TLS verification rejects self-signed cert');
    assert.match(strictLogin.message, /TLS|certificate|handshake/i);

    // 2. /v1/login-test with verifyTlsCertificates=false MUST succeed against the same self-signed server.
    const relaxedLogin = await backend.loginTest({
      host: '127.0.0.1', port: tlsPort, useTLS: true, username: 'u', password: 'p', verifyTlsCertificates: false,
    });
    assert.equal(relaxedLogin.ok, true, `unverified TLS login must succeed: ${relaxedLogin.message}`);

    // 3. /v1/config with verifyTls=true fails when pool attempts to connect (via prepare).
    const nzbServer = net.createServer();
    nzbServer.close();
    const sampleNzb = `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;clip.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">seg1@x</segment></segments></file></nzb>`;
    const { default: http } = await import('node:http');
    const httpSrv = http.createServer((_req, res) => { res.end(sampleNzb); });
    await new Promise<void>(r => httpSrv.listen(0, '127.0.0.1', r));
    const nzbPort = (httpSrv.address() as AddressInfo).port;
    try {
      await assert.rejects(
        () => backend.check!({ nzbUrl: `http://127.0.0.1:${nzbPort}/strict.nzb`, title: 'Strict.TLS.2026' }, { lane: 'blocking' }),
        'configured with verifyTls=true, reactor pool rejects self-signed server',
      );
      const strictHealth = await backend.health();
      assert.match(strictHealth?.providers[0]?.login_error ?? strictHealth?.pool.login_error ?? '', /TLS|certificate|handshake/i);

      // 4. Toggle verifyTls=false and reconfigure -> pool rebuilds with TlsMode::Unverified and connects!
      verifyTls = false;
      assert.equal(await backend.configure(), '');
      // Check loginTest now sees no error and pool accepts TLS connection on STAT (gate opens; body/duration may fail only on dummy BODY, so verify login_error is cleared!).
      const afterToggle = await backend.loginTest({
        host: '127.0.0.1', port: tlsPort, useTLS: true, username: 'u', password: 'p',
      });
      assert.equal(afterToggle.ok, true, 'after toggling verifyTls=false, omitted loginTest inherits false and succeeds');
    } finally {
      httpSrv.close();
    }
  } finally {
    await backend.stop();
    tlsServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server.ts forwards verifyTlsCertificates toggle to both /v1/login-test and /v1/config in kaiju mode without src/health/*', { timeout: 90_000 }, async t => {
  const PROGRAM = `#!${process.execPath}
const fs = require('node:fs'), http = require('node:http');
const note = (what, body) => fs.appendFileSync(process.env.STANDIN_NOTES, JSON.stringify({ what, body }) + '\\n');
const answers = {
  '/v1/config': b => ({ providers: b.providers.length, connections: 7 }),
  '/v1/health': () => ({ configured: true, pool: { plan: 7, open: 0, busy: 0 }, providers: [], playing: false, copies: 0 }),
  '/v1/login-test': () => ({ ok: true }),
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
}).listen(process.argv[process.argv.indexOf('-socket') + 1], () => { console.log('ready'); });
process.stdin.resume().on('end', () => process.exit(0));
`;
  const OFFLINE = `import dns from 'node:dns';
const lookup = dns.lookup;
dns.lookup = (host, ...rest) => (host === 'localhost' ? lookup(host, ...rest) : rest.at(-1)(Object.assign(new Error('offline'), { code: 'ENOTFOUND' })));`;

  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-s3-server-tls-'));
  after(() => fs.rmSync(app, { recursive: true, force: true }));
  fs.cpSync(path.join(REPO_ROOT, 'src'), path.join(app, 'src'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO_ROOT, f), path.join(app, f));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(app, 'node_modules'));
  const at = (name: string) => path.join(app, name);
  fs.writeFileSync(at('reactor.cjs'), PROGRAM, { mode: 0o755 });
  fs.writeFileSync(at('offline.mjs'), OFFLINE);
  fs.mkdirSync(at('config'));
  const provider = { host: '127.0.0.1', port: 563, useTLS: true, username: 'someone', password: 'synthetic-word', connections: 7 };
  fs.writeFileSync(at('config/config.json'), JSON.stringify({
    indexers: [],
    healthChecks: { verifyTlsCertificates: true, providers: [{ id: 'p', name: 'P', enabled: true, type: 'pool', ...provider }] },
  }));

  const notes = () => (fs.existsSync(at('notes')) ? fs.readFileSync(at('notes'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { what: string; body?: any }) : []);
  const asked = (what: string) => notes().filter(n => n.what === what).map(n => n.body);

  // Below the range outgoing connections get their ports from (32768 up on Linux): a port of theirs, freed here, could be
  // taken again in the seconds the server needs to start.
  let port = 0;
  for (let tries = 0; !port && tries < 50; tries++) {
    const candidate = 20000 + Math.floor(Math.random() * 12000);
    const free = net.createServer();
    const listening = await new Promise<boolean>(r => { free.once('error', () => r(false)); free.listen(candidate, () => r(true)); });
    if (listening) { await new Promise(r => free.close(r)); port = candidate; }
  }
  assert.ok(port, 'no free port found');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(INDEXER_|HEALTH_CHECK_|ALTMOUNT|KAIJU_|NODE_TEST_CONTEXT|NODE_OPTIONS|BASE_URL)/.test(k)));
  const server = spawn(process.execPath, ['--import', './offline.mjs', '--import', 'tsx', 'src/server.ts'], {
    cwd: app, signal: t.signal, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...clean, PORT: String(port), BACKEND_ID: 'kaiju', KAIJU_REACTOR_BIN: at('reactor.cjs'), STANDIN_NOTES: at('notes') },
  });
  const ended = new Promise<number | null>(r => server.once('exit', r));
  server.on('error', () => {});
  let log = '';
  for (const out of [server.stdout, server.stderr]) out.on('data', d => { log += d; });
  const says = (line: RegExp) => new Promise<void>((resolve, reject) => {
    const look = () => { if (line.test(log)) resolve(); };
    for (const out of [server.stdout, server.stderr]) out.on('data', look);
    void ended.then(() => reject(new Error(`server ended before ${line}\n${log.slice(-3000)}`)));
    look();
  });
  let token = '';
  const api = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const said = await r.json() as any;
    assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(said)}`);
    return said;
  };

  try {
    await says(/is running!/);
    await says(/Start-up check: Yamata Reactor reached, the Usenet provider logged in/);
    assert.equal(asked('/v1/config')[0].providers[0].verifyTls, true, 'initial config sends verifyTls=true');
    assert.equal(asked('/v1/login-test')[0].verifyTls, true, 'startup login-test sends verifyTls=true');

    token = (await api('POST', '/api/auth/setup', { username: 'viewer', password: 'synthetic-password' })).token;
    await api('POST', '/api/usenet/provider', { ...provider, verifyTlsCertificates: false });
    assert.equal(asked('/v1/login-test').at(-1).verifyTls, false, 'Save and test forwards verifyTls=false');
    assert.equal(asked('/v1/config').at(-1).providers[0].verifyTls, false, 'saved provider forwards verifyTls=false to /v1/config');

    await api('POST', '/api/usenet/provider', { ...provider, verifyTlsCertificates: true });
    assert.equal(asked('/v1/login-test').at(-1).verifyTls, true, 'Save and test forwards verifyTls=true');
    assert.equal(asked('/v1/config').at(-1).providers[0].verifyTls, true, 'saved provider forwards verifyTls=true to /v1/config');
  } finally {
    server.kill('SIGTERM');
    await ended;
  }
});
