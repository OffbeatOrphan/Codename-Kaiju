// An old config loads: the legacy text-search switch is dropped, an old config on the Play entry on a press gets the
// Ambush once, and one that named AltMount plays through the Yamata Reactor, which gets the saved Usenet provider; the
// config the UI reads and a page's save hold only what the pages show and the three old settings (the reduced shape). Settings
// deleted before 0.2.0, the first release, are not dropped any more (0.2.0 did that, and nothing reads them).
// Real config and settings routes over HTTP; the Backend is the fake Yamata Reactor.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createFakeReactor } from './parity/fake-reactor.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-BACKEND-SETTING-001', boundaries: ['Fake Yamata Reactor', 'Fabricated keys'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };
const configFile = root + '/config/config.json';
const diskConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
try {
  const reactor = await createFakeReactor(listen);
  // What an older Version saved for AltMount: an address where nothing may be asked any more.
  const oldBackendAsked = [];
  const oldBackend = await listen((req, res) => { oldBackendAsked.push(`${req.method} ${req.url}`); res.statusCode = 404; res.end('not found'); });
  const dead = 'http://127.0.0.1:1';

  const provider = { id: 'p1', name: 'News', host: 'news.example', port: 563, useTLS: true, username: 'u', password: 'p', enabled: true, type: 'pool' };
  // An old config: the Play entry on a press, an indexer opted out of the walk, per-indexer timeout fields, a
  // health-check connection cap, and the legacy text-search switch.
  const old = { altmountUrl: oldBackend, altmountApiKey: 'synthetic-old-key',
    distributor: { settings: { piece_inflight: 4, kaiju_share_pct: 50, altmount_share_pct: 50 }, altmountLogin: { username: 'altmount', password: 'synthetic-old-password' } },
    healthChecks: { providers: [provider], maxTotalConnections: 9, verifyTlsCertificates: false },
    play: { whenToResolve: 'on-tile-selection', healthCheckIndexers: { Direct: false } },
    indexers: [{ name: 'Direct', url: 'http://direct.example/api', apiKey: 'k', enabled: true, pagination: true, maxPages: 3, timeoutEnabled: false, timeout: 45 }],
    searchConfig: { tmdbApiKey: 'synthetic-tmdb' }, useTextSearch: true };
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(old));

  const { config } = await import(root + '/dist/config/index.js');
  const { updateSettings } = await import(root + '/dist/config/index.js');
  const { createSettingsRoutes } = await import(root + '/dist/routes/settings.js');
  const { getActiveBackend } = await import(root + '/dist/backends/index.js');
  await reactor.connect(p => import(`${root}/dist/${p}.js`));
  const { default: express } = await import(root + '/node_modules/express/index.js');
  const app = express();
  app.use(express.json());
  app.use('/api', createSettingsRoutes({ config, updateSettings }));
  const kaiju = await listen(app);
  const call = async (method, path, body) => {
    const r = await fetch(kaiju + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json() };
  };

  const checks = [];
  const check = async (name, fn) => { try { await fn(); checks.push({ name, status: 'pass' }); } catch (e) { checks.push({ name, status: 'fail', error: String(e?.message || e) }); } };

  /** The Yamata Reactor is the Backend, answers, and nothing is asked of the one the config names. */
  const reactorPlays = async () => {
    assert.equal(getActiveBackend().id, 'kaiju');
    assert.deepEqual(await getActiveBackend().status(), { ok: true, httpStatus: 200, message: 'Yamata Reactor is ready' });
    assert.deepEqual(oldBackendAsked, [], 'the old Backend is asked nothing');
  };
  await check('an old config that named AltMount plays through the Yamata Reactor, which gets its Usenet provider and its kept numbers', async () => {
    await reactorPlays();
    const { providers, settings } = reactor.configs.at(-1);
    assert.deepEqual(providers.map(p => [p.id, p.host, p.port, p.tls, p.verifyTls, p.username, p.password]), [['p1', 'news.example', 563, true, false, 'u', 'p']]);
    assert.deepEqual(settings, { piece_inflight: 4 }, 'AltMount\'s own numbers are gone');
    assert.deepEqual(diskConfig().distributor, { settings: { piece_inflight: 4 } }, 'and so is the login made for it, on disk');
  });

  // The settings API holds the reduced settings shape: it never sends the browser hidden
  // credentials (an older Version's for AltMount among them) or the old card order.
  await check('the config the UI reads holds only the three old settings and what the pages show: the Ambush, the Field Notes and the Playback page\'s name check', async () => {
    const { json } = await call('GET', '/api/config');
    assert.deepEqual(Object.keys(json).sort(), ['detailedLog', 'entryStyle', 'filters', 'headStartDownloads', 'play']);
    assert.deepEqual(Object.keys(json.play), ['whenToResolve', 'oddNamesLookedUp']);
  });

  await check('a page\'s save stores only those: connection settings (keys, providers, an old Backend) are never saved untested through it', async () => {
    const before = diskConfig();
    const put = await call('PUT', '/api/settings', {
      searchConfig: { tmdbApiKey: 'untested-key' }, healthChecks: { providers: [] }, altmountUrl: dead, altmountApiKey: 'untested',
      cardOrder: ['a'], indexers: [], entryStyle: 'compact',
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    const d = diskConfig();
    for (const k of ['searchConfig', 'healthChecks', 'altmountUrl', 'altmountApiKey', 'indexers']) assert.deepEqual(d[k], before[k], k);
    assert.equal(d.entryStyle, 'compact', 'the page\'s own setting is saved');
  });

  await check('an old config loses the legacy text-search switch, the connection cap and per-indexer timeout; pagination and the rest stay', async () => {
    const d = diskConfig();
    assert.equal('useTextSearch' in d, false);
    assert.equal('maxTotalConnections' in d.healthChecks, false);
    assert.equal('timeoutEnabled' in d.indexers[0], false);
    assert.equal('timeout' in d.indexers[0], false);
    assert.equal(d.indexers[0].name, 'Direct'); assert.equal(d.indexers[0].pagination, true); assert.equal(d.indexers[0].maxPages, 3);
    assert.equal(d.searchConfig.tmdbApiKey, 'synthetic-tmdb');
    assert.deepEqual(d.healthChecks.providers, [provider]); assert.equal(d.healthChecks.verifyTlsCertificates, false);
  });

  await check('an old config on the Play entry on a press gets the Ambush, and loses the opt-out of the walk', async () => {
    assert.deepEqual(diskConfig().play, { whenToResolve: 'on-results' }, 'on disk');
    const { json } = await call('GET', '/api/config');
    assert.equal(json.play.whenToResolve, 'on-results', 'in the config the UI reads');
  });

  await check('the Ambush move runs once: a later choice of the Play entry on a press stays', async () => {
    const put = await call('PUT', '/api/settings', { play: { whenToResolve: 'on-tile-selection' } });
    assert.equal(put.status, 200);
    assert.equal(diskConfig().play.whenToResolve, 'on-tile-selection');
    assert.equal(diskConfig().headStartMigrated, true);
  });

  await check('asking for another Backend changes nothing: the Yamata Reactor stays the Backend', async () => {
    for (const backend of ['nzbdav', 'altmount']) {
      await call('PUT', '/api/settings', { backend, nzbdavUrl: dead });
      const d = diskConfig();
      assert.equal(d.backend, undefined); assert.equal(d.nzbdavUrl, undefined);
      await reactorPlays();
    }
  });

  await check('the NZB database card is gone, and so are its cache routes; the old Backend test and the old POST save are gone too', async () => {
    for (const [method, path] of [['POST', '/api/play/test'], ['POST', '/api/settings'], ['GET', '/api/play/cache'], ['DELETE', '/api/play/cache'], ['GET', '/api/play/cache/entries'],
      ['DELETE', '/api/play/cache/ready'], ['DELETE', '/api/play/cache/failed'], ['DELETE', '/api/play/cache/entry?key=x']]) {
      const r = await fetch(kaiju + path, { method });
      await r.arrayBuffer();
      assert.equal(r.status, 404, `${method} ${path}`);
    }
  });
  await check('the streaming-mode choice is gone: asking for it saves nothing', async () => {
    const r = await call('PUT', '/api/settings', { streamingMode: 'stremio' });
    assert.equal(r.status, 200);
    assert.equal(r.json.streamingMode, undefined);
    assert.equal(diskConfig().streamingMode, undefined);
  });
  Object.assign(report, { status: checks.every(c => c.status === 'pass') ? 'pass' : 'fail', results: checks });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
