// Codename: Kaiju's number: 0.2.0, read from one place. An image built with a number
// carries it (CODENAME_KAIJU_VERSION, set by the Dockerfile from its VERSION build argument; a Test Version's is
// 0.2.0-test.N), and without one Codename: Kaiju says the package's. Indexers see `Codename-Kaiju/<number>`, and the add-on
// manifest and the server's version answers (/health, Status) say the same number.
// Started as on a real computer: the real server process (dist/server.js) for its answers, then the play-time world
// (parity/play-time-world.mjs) with the fake indexer for what an indexer sees. The image's number is read once, at
// startup, so the image's stage runs this file again as a new process (CODENAME_KAIJU_VERSION_STAGE=image), as an image
// started with the number would be.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const stage = process.env.CODENAME_KAIJU_VERSION_STAGE ?? 'package';
const report = { id: 'INT-APP-VERSION-001', backend: 'altmount', stage,
  boundaries: ['The real server process (dist/server.js) on its own config.json and users.json', ...PLAY_TIME_BOUNDARIES] };
const jwt = createRequire(root + '/package.json')('jsonwebtoken');
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };
const until = async (what, ok, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) if (ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};

/** The number this stage's Codename: Kaiju must say: the package's, 0.2.0, or the image's Test Version number. */
const IMAGE_NUMBER = '0.2.0-test.1';
const expected = stage === 'image' ? IMAGE_NUMBER : '0.2.0';

/** The server's own answers, from the real server process started as on a real computer (env as this stage's). */
async function serverAnswers() {
  const SECRET = 'synthetic-secret';
  const user = { id: 'u1', username: 'synthetic', passwordHash: 'x', manifests: [{ id: 'synthetic-manifest', name: 'Main', createdAt: '2026-11-30T00:00:00Z' }], createdAt: '2026-11-30T00:00:00Z' };
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/users.json', JSON.stringify({ jwtSecret: SECRET, users: [user] }, null, 2));
  const port = await listen(() => {}).then(u => { servers.pop().close(); return new URL(u).port; });
  let out = '';
  const app = spawn(process.execPath, [root + '/dist/server.js'], { cwd: root, env: { ...process.env, PORT: port }, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', d => { out += d; });
  app.stderr.on('data', d => { out += d; });
  try {
    await until('the server to listen', () => /is running/.test(out));
    const at = p => `http://127.0.0.1:${port}${p}`;
    const token = jwt.sign({ userId: user.id, username: user.username }, SECRET, { expiresIn: '1h' });
    const health = await fetch(at('/health')).then(r => r.json());
    const status = await fetch(at('/api/status'), { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
    const manifest = await fetch(at('/stremio/synthetic-manifest/manifest.json')).then(r => r.json());
    return { health: health.version, status: status.version, manifest: manifest.version };
  } catch (e) {
    throw new Error(`${e.message}\nserver output: ${out.slice(-3000)}`);
  } finally {
    const gone = new Promise(r => app.once('exit', r));
    app.kill('SIGKILL');
    await gone;
  }
}

/** The User-Agents the fake indexer saw while the world listed a film. */
async function indexerSees(w, id) {
  w.cinemeta.add(id, { name: `Codename Kaiju Version ${id}`, year: '2026' });
  const from = w.indexer.searches.length;
  await w.list('movie', id);
  const seen = w.indexer.searches.slice(from).map(s => s.ua);
  assert.ok(seen.length > 0, 'the list asked the indexer');
  return [...new Set(seen)];
}

const scenarios = [
  {
    name: `the server's version answers and the add-on manifest say ${expected}`,
    run: async () => {
      const said = await serverAnswers();
      assert.deepEqual(said, { health: expected, status: expected, manifest: expected });
      return said;
    },
  },
  {
    name: `the fake indexer receives User-Agent Codename-Kaiju/${expected}`,
    run: async w => {
      const seen = await indexerSees(w, stage === 'image' ? 'tt0055502' : 'tt0055501');
      assert.deepEqual(seen, [`Codename-Kaiju/${expected}`]);
      return seen;
    },
  },
];
if (stage === 'image') {
  scenarios.push({
    name: 'CODENAME_KAIJU_USER_AGENT still replaces the whole User-Agent',
    run: async w => {
      process.env.CODENAME_KAIJU_USER_AGENT = 'Synthetic-Agent/9.9';
      try {
        const seen = await indexerSees(w, 'tt0055503');
        assert.deepEqual(seen, ['Synthetic-Agent/9.9']);
        return seen;
      } finally { delete process.env.CODENAME_KAIJU_USER_AGENT; }
    },
  });
} else {
  scenarios.push({
    name: `an image built with the number ${IMAGE_NUMBER} says it everywhere`,
    run: async () => {
      const image = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
        env: { ...process.env, CODENAME_KAIJU_VERSION_STAGE: 'image', CODENAME_KAIJU_VERSION: IMAGE_NUMBER, INTEGRATION_RESULTS: `${output}.image` },
        encoding: 'utf8', timeout: 90_000, maxBuffer: 256 * 1024 ** 2,
      });
      const line = (image.stdout ?? '').split('\n').find(l => l.startsWith('INTEGRATION RESULT '));
      assert.ok(line, `the image's Codename: Kaiju answered (exit ${image.status}): ${(image.stderr ?? '').slice(-2000)}`);
      const seen = JSON.parse(line.slice('INTEGRATION RESULT '.length));
      assert.equal(seen.status, 'pass', JSON.stringify(seen));
      return seen;
    },
  });
}

try {
  if (stage === 'package') delete process.env.CODENAME_KAIJU_VERSION;
  let w;
  const results = [];
  for (const s of scenarios) {
    try {
      if (!w && s !== scenarios[0]) w = await createPlayTimeWorld({ root, listen });
      results.push({ name: s.name, status: 'pass', seen: await s.run(w) });
    } catch (e) { results.push({ name: s.name, status: 'fail', error: String(e?.stack || e) }); }
  }
  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
