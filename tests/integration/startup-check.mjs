// Codename: Kaiju's start-up check file: each time Codename: Kaiju starts it checks that its Yamata Reactor answers and
// that the Usenet provider logs in, with the checks the Usenet page runs, and writes the result with its own Version into
// `config/startup-check.json`, for the helper to read after an update. A Reactor that answers is written as
// `altmount: 'reached'`: the word an older helper reads before it keeps an update. The provider's login is
// "logged in", "failed" or "not set up" (a pass). A file from an earlier start never stands for this one. It never
// searches an indexer or plays a title, and nothing new listens on the network: the helper only reads the file.
// The real server process (dist/server.js) starts the fake Yamata Reactor as its own program, with the fake news server;
// its config folder is kept from one start to the next.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createFakeReactor } from './parity/fake-reactor.mjs';
import { startFakeNntp } from './parity/fake-nntp.mjs';
import { freePorts } from './parity/free-ports.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-STARTUP-CHECK-001', boundaries: ['The real server process (dist/server.js) on its own config.json',
  'Fake Yamata Reactor, started by the server as its own program; it logs in to the provider as the real one does',
  'The fake news server (parity/fake-nntp.mjs) as the Usenet provider', 'A fake indexer recording what it is asked',
  'Synthetic provider and indexer details'], results: [] };

const servers = [];
const listenOn = async (handler, port = 0) => {
  const s = http.createServer(handler);
  await new Promise(r => s.listen(port, '127.0.0.1', r));
  servers.push(s);
  return s.address().port;
};
const until = async (what, ok, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) if (await ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const configFile = root + '/config/config.json';
const checkFile = root + '/config/startup-check.json';
const saved = () => { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return null; } };
const startupCheck = () => { try { return JSON.parse(fs.readFileSync(checkFile, 'utf8')); } catch { return null; } };

/** The TCP ports something listens on in this network namespace (the runner gives each suite its own). */
const listening = () => new Set(['/proc/net/tcp', '/proc/net/tcp6'].flatMap(f => {
  try { return fs.readFileSync(f, 'utf8').trim().split('\n').slice(1); } catch { return []; }
}).map(l => l.trim().split(/\s+/)).filter(c => c[3] === '0A').map(c => parseInt(c[1].split(':').pop(), 16)));

let reactor, app, out = '', kaiju = '', kaijuPort = 0, startedAt = 0;
const VERSION = '0.1.1-test.2';
const startServer = async (env = {}, port) => {
  out = '';
  kaijuPort = port ?? (await freePorts(1))[0];
  kaiju = `http://127.0.0.1:${kaijuPort}`;
  startedAt = Date.now();
  app = spawn(process.execPath, [root + '/dist/server.js'], { cwd: root,
    env: { ...process.env, PORT: String(kaijuPort), CODENAME_KAIJU_VERSION: VERSION, ...reactor.env(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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
const step = async (id, fn) => { await fn(); report.results.push({ id, status: 'pass' }); };

try {
  const news = await startFakeNntp();
  reactor = await createFakeReactor(async handler => `http://127.0.0.1:${await listenOn(handler)}`);
  const indexerAsked = [];
  const indexerPort = await listenOn((req, res) => {
    indexerAsked.push(new URL(req.url, 'http://x').searchParams.get('t'));
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end('<rss><channel></channel></rss>');
  });
  const writeConfig = providers => fs.writeFileSync(configFile, JSON.stringify({ ...(saved() ?? { cacheEnabled: true, cacheTTL: 9000 }),
    indexers: [{ name: 'Fake', url: `http://127.0.0.1:${indexerPort}/api`, apiKey: 'synthetic-indexer-key', enabled: true }],
    healthChecks: { ...saved()?.healthChecks, providers } }, null, 2));
  fs.mkdirSync(root + '/config', { recursive: true });
  writeConfig([news.provider('Synthetic News')]);
  // What an earlier start left: a passing file of another Version. It must never stand for this start.
  fs.writeFileSync(checkFile, JSON.stringify({ version: '0.0.9', altmount: 'reached', provider: 'logged in' }));

  await step('a good start: the file says this Version, the Reactor reached, the provider logged in', async () => {
    const preListening = listening();
    await startServer();
    const atListen = startupCheck();
    assert.ok(atListen === null || atListen.version === VERSION, `an earlier start's file is gone by the time Codename: Kaiju listens: ${JSON.stringify(atListen)}`);
    await until('the file to say the Reactor was reached', () => startupCheck()?.altmount === 'reached' && startupCheck().provider === 'logged in');
    const file = startupCheck();
    assert.equal(file.version, VERSION, 'its own Version');
    assert.equal((await (await fetch(kaiju + '/health')).json()).version, file.version, 'the number Codename: Kaiju answers with');
    assert.equal(file.provider, 'logged in', JSON.stringify(file));
    assert.ok(news.state.logins >= 1, 'it logged in to the provider');
    assert.ok(Date.parse(file.checkedAt) >= startedAt - 1000, `checked at this start: ${file.checkedAt}`);
    assert.ok(Date.parse(file.startedAt) >= startedAt - 1000, `this start's time: ${file.startedAt}`);
    // Nothing new listens: the Reactor is asked over a private socket, so Codename: Kaiju's port is the only new one.
    assert.equal(reactor.starts().length, 1, 'the server started its Reactor');
    assert.deepEqual([...listening()].filter(p => !preListening.has(p)), [kaijuPort], 'only Codename: Kaiju\'s own port listens');
  });

  await step('the check never searches an indexer or plays a title', async () => {
    assert.deepEqual(indexerAsked.filter(t => t !== 'caps'), [], `the indexer was asked only for its caps: ${JSON.stringify(indexerAsked)}`);
    assert.deepEqual([news.state.reads, news.state.stats], [[], []], 'no article was read or looked up');
    assert.deepEqual(reactor.calls.map(c => `${c.method} ${c.path}`).filter(c => !/^(GET \/v1\/(health|live|notices)|POST \/v1\/(config|login-test))$/.test(c)), [],
      'the Reactor was asked only to be set up and checked');
    assert.equal(reactor.configs.at(-1).providers.length, 1);
  });

  await step('a Reactor that cannot start is written as "not reached", with what went wrong; with none to log in, the provider\'s login is not said to be wrong', async () => {
    await stopServer();
    await startServer({ KAIJU_REACTOR_BIN: root + '/no-such-program' });
    await until('this start\'s file', () => startupCheck()?.provider);
    const file = startupCheck();
    assert.equal(file.version, VERSION);
    assert.equal(file.altmount, 'not reached', JSON.stringify(file));
    assert.match(file.altmountDetail, /could not reach the Yamata Reactor/, JSON.stringify(file));
    assert.equal(file.provider, 'failed', JSON.stringify(file));
    assert.match(file.providerDetail, /couldn't test the login/, JSON.stringify(file));
  });

  // One cut connection, or a provider still counting the old Version's connections, must not undo a good update.
  await step('a login cut off, then refused for too many connections (502, 481 or 482), is tried again until the provider logs in', async () => {
    await stopServer();
    const before = news.state.logins;
    news.answerLogins(null, '502 Too many connections', '481 Exceeded maximum number of connections', '482 too many connections for this user');
    await startServer();
    await until('the file to say the provider logged in', () => startupCheck()?.provider === 'logged in', 35_000);
    assert.equal(news.state.logins - before, 5, 'the fifth login was the good one');
    assert.equal(startupCheck().altmount, 'reached', JSON.stringify(startupCheck()));
    await new Promise(r => setTimeout(r, 5000));
    assert.equal(news.state.logins - before, 5, 'once logged in, it is not tried again');
  });

  await step('a password the provider rejects is written as "failed", the Reactor reached, and not tried again', async () => {
    await stopServer();
    const before = news.state.logins;
    news.refuseLogins(true);
    news.answerLogins('481 Too many failed logins'); // trying again could lock the account
    await startServer();
    await until('the file to say the Reactor was reached', () => startupCheck()?.altmount === 'reached');
    const file = startupCheck();
    assert.equal(file.provider, 'failed', JSON.stringify(file));
    assert.match(file.providerDetail, /Login failed/, JSON.stringify(file));
    await new Promise(r => setTimeout(r, 5000)); // past the first two waits (1 s, 2 s)
    assert.equal(news.state.logins - before, 1, 'the rejected password was sent once');
    news.refuseLogins(false);
  });

  await step('no provider set up is written as "not set up", a pass', async () => {
    await stopServer();
    writeConfig([]);
    const logins = news.state.logins;
    await startServer();
    await until('the file to say the Reactor was reached', () => startupCheck()?.altmount === 'reached');
    const file = startupCheck();
    assert.equal(file.provider, 'not set up', JSON.stringify(file));
    assert.equal(news.state.logins, logins, 'no login was tried');
  });
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: out.slice(-4000) });
} finally {
  app?.kill('SIGKILL');
  reactor?.close();
  servers.forEach(s => s.close());
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
