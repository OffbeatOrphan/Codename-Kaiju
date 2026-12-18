// AltMount is Codename: Kaiju's only Backend: an old config naming NzbDAV is read as AltMount,
// its nzbdav* play settings load with no streaming-mode key and lose the delivery, buffers, User-Agents, search cache
// and Source memory settings,
// the list-time health-check settings, Auto-queue's setting and the backup settings are dropped
// from an old config and from a save by an old page, an old config on the Play entry on a press gets the Ambush once,
// the old Regeneration settings are dropped and an old config with its main switch off plays with the
// Play entry on, AltMount "test connection"; the config the UI reads and a page's save hold only the Results
// settings and the Ambush (the reduced shape: AltMount's settings are Codename: Kaiju's own).
// Real config/settings/test routes over HTTP; the Backend is a fake AltMount on loopback.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-BACKEND-SETTING-001', boundaries: ['Fake AltMount answers only POST /api/nzb/streams', 'Fabricated keys'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };
const configFile = root + '/config/config.json';
const diskConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
try {
  const GOOD = 'good-key';
  let mode = 'ok';
  const fake = await listen((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/nzb/streams') { res.statusCode = 404; return res.end('not found'); }
    req.resume();
    if (req.headers['x-api-key'] !== GOOD) { res.statusCode = 401; return res.end('{"error":"unauthorized"}'); }
    if (mode === 'integration-off') { res.statusCode = 404; return res.end('{"error":"Stremio integration is disabled"}'); }
    res.statusCode = 400; res.setHeader('Content-Type', 'application/json'); res.end('{"error":"file or nzb_url is required"}');
  });
  const dead = 'http://127.0.0.1:1';

  // An install that chose NzbDAV as its Backend, with AltMount set up beside it.
  const NZBDAV_KEYS = { backend: 'nzbdav', nzbdavUrl: 'http://nzbdav.example:3000', nzbdavApiKey: 'old-nzbdav-key',
    nzbdavWebdavUrl: 'http://nzbdav.example:8080', nzbdavWebdavUser: 'wu', nzbdavWebdavPassword: 'wp',
    nzbdavMoviesCategory: 'M', nzbdavTvCategory: 'T' };
  // Its play settings under their old names, each off its default.
  const OLD_PLAY = { streamingMode: 'nzbdav', nzbdavStreamingMethod: 'direct', nzbdavStreamBufferMB: 64, nzbdavPipeBufferMB: 4, nzbdavCacheTimeouts: false };
  // Its list-time health-check settings and Auto-queue's setting, beside the provider, cap and TLS choice that stay.
  const provider = { id: 'p1', name: 'News', host: 'news.example', port: 563, useTLS: true, username: 'u', password: 'p', enabled: true, type: 'pool' };
  const OLD_LIST_TIME = { enabled: true, mode: 'full', archiveInspection: true, sampleCount: 7, nzbsToInspect: 6, inspectionMethod: 'smart',
    smartBatchSize: 3, smartAdditionalRuns: 1, smartMinHealthy: 1, hideBlocked: true, maxConnections: 12, healthCheckIndexers: { Ninja: false } };
  const healthChecks = { ...OLD_LIST_TIME, providers: [provider], maxTotalConnections: 9, verifyTlsCertificates: false, autoQueueMode: 'top' };
  // Its Regeneration settings: the old default, the Play entry on a press, backups and the list entry's attempts cap.
  // And every setting of the old group, its main switch off.
  const OLD_GROUP = { enabled: false, userPickFallback: 'uf-lobby', preferenceMode: 'speed', candidateCount: 5, sampleCount: 7, archiveInspection: false,
    priorityMoviesTimeoutSeconds: 60, priorityTvTimeoutSeconds: 20, prioritySeasonPackTimeoutSeconds: 45,
    speedMoviesTimeoutSeconds: 10, speedTvTimeoutSeconds: 5, speedSeasonPackTimeoutSeconds: 10 };
  const oldPlayGroup = { ...OLD_GROUP, whenToResolve: 'on-tile-selection', desiredBackups: 1, backupProcessingLimit: 2, maxAttempts: 4 };
  const OLD_METHODS = { movieSearchMethod: ['imdb'], tvSearchMethod: ['imdb', 'text'], animeMovieSearchMethod: ['text'], animeTvSearchMethod: ['text'] };
  // Its delivery, buffers, User-Agents, search cache and Source memory settings (now fixed values).
  const FIXED = { playDeliveryMethod: 'pipe', playStreamBufferMB: 32, playPipeBufferMB: 2, playCacheTimeouts: false,
    userAgents: { indexerSearch: 'Custom/1.0', nzbDownload: 'Custom/1.0', webdavOperations: 'Custom/1.0', general: 'Custom/1.0' },
    cacheEnabled: false, cacheTTL: 60, filterDeadNzbs: false, healthyNzbDbMode: 'storage', healthyNzbDbTTL: 60, healthyNzbDbMaxSizeMB: 1,
    deadNzbDbMode: 'time', deadNzbDbTTL: 60, deadNzbDbMaxSizeMB: 1,
    autoPlay: { enabled: false, method: 'matchingIndex', attributes: [] } };
  const old = { ...FIXED,
    altmountUrl: fake, altmountApiKey: GOOD, altmountPrepareTimeout: 120, ...NZBDAV_KEYS, ...OLD_PLAY, healthChecks, play: oldPlayGroup,
    // Its search methods, on an indexer and in the search settings.
    indexers: [{ name: 'Direct', url: 'http://direct.example/api', apiKey: 'k', enabled: true, ...OLD_METHODS }],
    searchConfig: { movieSearchMethod: 'text', tvSearchMethod: 'imdb', useTextSearchForAnime: true, tmdbApiKey: 'synthetic-tmdb' }, useTextSearch: true };
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(old));

  const { config } = await import(root + '/dist/config/index.js');
  const { updateSettings } = await import(root + '/dist/config/index.js');
  const { createSettingsRoutes } = await import(root + '/dist/routes/settings.js');
  const { createPlayApiRoutes } = await import(root + '/dist/routes/play.js');
  const { default: express } = await import(root + '/node_modules/express/index.js');
  const app = express();
  app.use(express.json());
  app.use('/api', createSettingsRoutes({ config, updateSettings }));
  app.use('/api/play', createPlayApiRoutes({ config }));
  const kaiju = await listen(app);
  const call = async (method, path, body) => {
    const r = await fetch(kaiju + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json() };
  };

  const checks = [];
  const check = async (name, fn) => { try { await fn(); checks.push({ name, status: 'pass' }); } catch (e) { checks.push({ name, status: 'fail', error: String(e?.message || e) }); } };

  await check('an old config naming NzbDAV is read as AltMount: test connection reaches AltMount', async () => {
    const r = await call('POST', '/api/play/test', {});
    assert.equal(r.status, 200); assert.match(r.json.message, /successful/i);
  });

  await check('the NzbDAV settings are gone from disk and from the config the UI reads; the rest is kept', async () => {
    const d = diskConfig();
    for (const k of Object.keys(NZBDAV_KEYS)) assert.equal(d[k], undefined, k);
    assert.equal(d.altmountUrl, fake); assert.equal(d.altmountApiKey, GOOD);
    const { json } = await call('GET', '/api/config');
    for (const k of Object.keys(NZBDAV_KEYS)) assert.equal(json[k], undefined, k);
  });

  // The settings API holds the reduced settings shape: it never sends the browser hidden
  // credentials (AltMount's among them) or the old card order.
  await check('the config the UI reads holds only what the pages show: the Results settings, the Ambush, the Field Notes and the Playback page\'s name check', async () => {
    const { json } = await call('GET', '/api/config');
    assert.deepEqual(Object.keys(json).sort(), ['detailedLog', 'entryStyle', 'filters', 'headStartDownloads', 'play']);
    assert.deepEqual(Object.keys(json.play), ['whenToResolve', 'oddNamesLookedUp']);
  });

  await check('a page\'s save stores only those: connection settings (keys, providers, AltMount) are never saved untested through it', async () => {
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

  // Old play settings are renamed and then go with the delivery, buffer and Source memory settings.
  await check('old play settings load as nothing: no streaming mode, delivery, buffers or timed-out switch', async () => {
    const d = diskConfig();
    const { json } = await call('GET', '/api/config');
    for (const k of [...Object.keys(OLD_PLAY), ...Object.keys(FIXED)]) {
      assert.equal(k in d, false, `${k} on disk`);
      assert.equal(k in json, false, `${k} in the config the UI reads`);
    }
  });

  await check('a delivery, buffer, User-Agent, cache, Source memory or auto-play setting sent by an old page is not saved', async () => {
    const put = await call('PUT', '/api/settings', { ...FIXED });
    assert.equal(put.status, 200);
    const d = diskConfig();
    for (const k of Object.keys(FIXED)) {
      assert.equal(k in d, false, `${k} on disk`);
      assert.equal(k in put.json, false, `${k} in the answer`);
    }
  });

  await check('an old config holding Auto-queue loads without it; its other health-check settings are kept', async () => {
    const d = diskConfig().healthChecks;
    assert.equal('autoQueueMode' in d, false, 'on disk');
    assert.deepEqual(d.providers, [provider]); assert.equal(d.maxTotalConnections, 9); assert.equal(d.verifyTlsCertificates, false);
  });

  await check('an old config loses the list-time health-check settings and keeps the rest', async () => {
    const d = diskConfig();
    for (const k of Object.keys(OLD_LIST_TIME)) assert.equal(d.healthChecks[k], undefined, k);
    assert.deepEqual(d.healthChecks.providers, [provider]);
    assert.equal(d.healthChecks.maxTotalConnections, 9); assert.equal(d.healthChecks.verifyTlsCertificates, false);
  });

  await check('an old config loses the search methods, on every indexer and in the search settings; the rest is kept', async () => {
    const d = diskConfig();
    for (const k of Object.keys(OLD_METHODS)) {
      assert.equal(k in d.indexers[0], false, `indexers[0].${k} on disk`);
    }
    for (const k of ['movieSearchMethod', 'tvSearchMethod', 'useTextSearchForAnime']) assert.equal(k in d.searchConfig, false, `searchConfig.${k}`);
    assert.equal('useTextSearch' in d, false);
    assert.equal(d.indexers[0].name, 'Direct'); assert.equal(d.searchConfig.tmdbApiKey, 'synthetic-tmdb');
  });

  await check('an old config on the Play entry on a press gets the Ambush, and loses the backup settings and the attempts cap', async () => {
    const d = diskConfig().play;
    assert.equal(d.whenToResolve, 'on-results', 'on disk');
    for (const k of ['desiredBackups', 'backupProcessingLimit', 'maxAttempts']) assert.equal(k in d, false, `${k} on disk`);
    const { json } = await call('GET', '/api/config');
    assert.equal(json.play.whenToResolve, 'on-results', 'in the config the UI reads');
    for (const k of ['desiredBackups', 'backupProcessingLimit', 'maxAttempts']) assert.equal(k in json.play, false, `${k} in the config the UI reads`);
  });

  await check('an old config loses every old Regeneration setting and the AltMount prepare cap', async () => {
    const d = diskConfig();
    for (const k of Object.keys(OLD_GROUP)) assert.equal(k in d.play, false, `${k} on disk`);
    assert.equal('altmountPrepareTimeout' in d, false, 'the prepare cap on disk');
    const { json } = await call('GET', '/api/config');
    for (const k of Object.keys(OLD_GROUP)) assert.equal(k in json.play, false, `${k} in the config the UI reads`);
    assert.equal('altmountPrepareTimeout' in json, false, 'the prepare cap in the config the UI reads');
  });

  await check('an old config with the main switch off plays with the Play entry on', async () => {
    const { requestContext } = await import(root + '/dist/requestContext.js');
    const { buildStreams } = await import(root + '/dist/addon/streamBuilder.js');
    const result = { title: 'Synthetic.Movie.2026.1080p.WEB-DL.x264-CK', link: 'http://indexer.example/nzb/1', indexerName: 'Direct', size: 2e9 };
    const built = requestContext.run({ baseUrl: 'http://kaiju.example', pathPrefix: '', manifestKey: 'm' },
      () => buildStreams({ allResults: [result], play: { sessionKey: 'sk-332', type: 'movie' }, now: Date.now() }));
    assert.equal(built.streams.length, 2, 'the Play entry above the one list entry');
    assert.match(new URL(built.streams[0].url).pathname, /\/play\/stream\/play-entry$/, 'the first entry is the Play entry');
    assert.ok(built.regenerationGroupId, 'a list entry that fails walks on down the list');
  });

  await check('a deleted setting sent by an old page is not saved', async () => {
    const put = await call('PUT', '/api/settings', {
      healthChecks: { providers: [provider], maxTotalConnections: 9, inspectionMethod: 'fixed', nzbsToInspect: 4, hideBlocked: false, autoQueueMode: 'all' },
      play: { ...OLD_GROUP, desiredBackups: 2, backupProcessingLimit: 1, maxAttempts: 5 },
      altmountPrepareTimeout: 90,
    });
    assert.equal(put.status, 200);
    const d = diskConfig();
    for (const k of ['inspectionMethod', 'nzbsToInspect', 'hideBlocked', 'autoQueueMode']) assert.equal(d.healthChecks[k], undefined, k);
    assert.equal(d.healthChecks.maxTotalConnections, 9);
    for (const k of ['desiredBackups', 'backupProcessingLimit', 'maxAttempts', ...Object.keys(OLD_GROUP)]) assert.equal(d.play[k], undefined, k);
    assert.equal(d.altmountPrepareTimeout, undefined, 'the prepare cap');
  });

  await check('the Ambush move runs once: a later choice of the Play entry on a press stays', async () => {
    const put = await call('PUT', '/api/settings', { play: { enabled: true, whenToResolve: 'on-tile-selection' } });
    assert.equal(put.status, 200);
    assert.equal(diskConfig().play.whenToResolve, 'on-tile-selection');
    assert.equal(diskConfig().headStartMigrated, true);
  });

  await check('asking for NzbDAV changes nothing: AltMount stays the Backend', async () => {
    await call('PUT', '/api/settings', { backend: 'nzbdav', nzbdavUrl: dead });
    const d = diskConfig();
    assert.equal(d.backend, undefined); assert.equal(d.nzbdavUrl, undefined);
    const r = await call('POST', '/api/play/test', {});
    assert.equal(r.status, 200); assert.match(r.json.message, /successful/i);
  });

  await check('test connection: wrong key is a clear error', async () => {
    const r = await call('POST', '/api/play/test', { altmountUrl: fake, altmountApiKey: 'bad' });
    assert.equal(r.status, 502); assert.match(r.json.message, /API key/);
    assert.ok(!r.json.message.includes('bad-secret'));
  });
  await check('test connection: AltMount down is a clear error', async () => {
    const r = await call('POST', '/api/play/test', { altmountUrl: dead, altmountApiKey: GOOD });
    assert.equal(r.status, 500); assert.match(r.json.message, /not reachable/);
  });
  await check('test connection: Stremio integration off is a clear error', async () => {
    mode = 'integration-off';
    const r = await call('POST', '/api/play/test', { altmountUrl: fake, altmountApiKey: GOOD });
    mode = 'ok';
    assert.equal(r.status, 502); assert.match(r.json.message, /Stremio integration is turned off/);
  });
  await check('test connection: missing URL or key is a clear error', async () => {
    const a = await call('POST', '/api/play/test', { altmountUrl: '', altmountApiKey: GOOD });
    assert.equal(a.status, 400); assert.match(a.json.message, /URL is required/);
    const b = await call('POST', '/api/play/test', { altmountUrl: fake, altmountApiKey: '' });
    assert.equal(b.status, 400); assert.match(b.json.message, /API key is required/);
  });
  await check('the NZB database card is gone, and so are its cache routes', async () => {
    for (const [method, path] of [['GET', '/api/play/cache'], ['DELETE', '/api/play/cache'], ['GET', '/api/play/cache/entries'],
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
