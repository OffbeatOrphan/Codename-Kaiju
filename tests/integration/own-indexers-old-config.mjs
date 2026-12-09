// Codename: Kaiju searches only its own indexers. An old config that still holds settings of a search
// service Codename: Kaiju no longer has is loaded through Codename: Kaiju's start: it starts, logs one line naming
// the fields it dropped, serves the stream list from its own indexer and asks nothing but the loopback fakes, and a
// later save does not write the fields back (an old page that still sends them included).
// Tested through the one seam, the stream list in the play-time world (parity/play-time-world.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-OWN-INDEXERS-OLD-CONFIG-001', backend: 'altmount', boundaries: PLAY_TIME_BOUNDARIES };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

const configFile = root + '/config/config.json';
const diskConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
// The removed services' settings an old config can hold, switched on with a login, so that an app that still read them would
// search there: EasyNews, and Prowlarr as the index manager with its synced indexers, NZBHydra's settings beside it.
// Their addresses are outside loopback: an app that asked them would be caught below.
const OLD_SERVICE = {
  indexManager: 'prowlarr',
  prowlarrUrl: 'http://prowlarr.invalid:9696', prowlarrApiKey: 'synthetic-prowlarr-key', prowlarrTimeoutEnabled: true, prowlarrTimeout: 7,
  nzbhydraUrl: 'http://nzbhydra.invalid:5076', nzbhydraApiKey: 'synthetic-nzbhydra-key', nzbhydraUsername: 'synthetic-user',
  nzbhydraPassword: 'synthetic-password', nzbhydraTimeoutEnabled: true, nzbhydraTimeout: 7,
  syncedIndexers: [{ id: '1', name: 'Synced One', enabledForSearch: true, pagination: false,
    capabilities: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }],
  easynewsEnabled: true, easynewsUsername: 'synthetic-user', easynewsPassword: 'synthetic-password', easynewsPagination: true,
  easynewsMaxPages: 2, easynewsTimeoutEnabled: true, easynewsTimeout: 7, easynewsMode: 'nzb', easynewsHealthCheck: false,
};

try {
  fs.writeFileSync(configFile, JSON.stringify({ indexers: [], ...OLD_SERVICE }, null, 2));
  // Every request Codename: Kaiju makes, once the world has sent its fakes' ones to loopback (axios runs the interceptor added
  // last first, so this one, added before the world's, sees the rewritten address).
  const { default: axios } = await import(root + '/node_modules/axios/index.js');
  const outside = [];
  axios.interceptors.request.use(cfg => { if (cfg.url && !/^https?:\/\/127\.0\.0\.1[:/]/.test(cfg.url)) outside.push(cfg.url); return cfg; });
  // Codename: Kaiju's start: the config is loaded (and its migrations run) when the world loads Codename: Kaiju's modules.
  const startLines = [];
  const saved = { log: console.log, warn: console.warn };
  console.log = console.warn = (...a) => { startLines.push(a.map(String).join(' ')); };
  let w;
  try { w = await createPlayTimeWorld({ root, listen }); } finally { Object.assign(console, saved); }

  const dropped = startLines.filter(l => /dropped/i.test(l) && /no longer has/.test(l));
  assert.equal(dropped.length, 1, `one start line names the dropped fields:\n${startLines.join('\n')}`);
  for (const k of Object.keys(OLD_SERVICE)) assert.ok(dropped[0].includes(k), `the line names ${k}: ${dropped[0]}`);
  assert.deepEqual(Object.keys(w.configData).filter(k => k in OLD_SERVICE), [], 'the live config has none of them');

  // The stream list, from the own indexer only.
  const id = 'tt9438001';
  const title = 'Codename.Kaiju.Own.Indexers.2026.2160p.WEB-DL.H265-GRP';
  const media = Buffer.from('Codename: Kaiju own indexers bytes: 0123456789abcdefghijklmnopqrstuvwxyz');
  const link = w.backend.addMovie('OWN438', title, media);
  w.indexer.offer(id, [{ tag: 'OWN438', title, media, link, size: 20 * 1024 ** 3 }]);
  const lines = [];
  console.log = (...a) => { lines.push(a.map(String).join(' ')); };
  let streams;
  try { streams = await w.list('movie', id); } finally { console.log = saved.log; }
  assert.ok(streams.length >= 1, 'the stream list is served');
  assert.ok(streams.some(s => JSON.stringify(s).includes('OWN438') || JSON.stringify(s).includes('Own.Indexers') || JSON.stringify(s).includes('Own Indexers')),
    `the own indexer's Source is listed: ${JSON.stringify(streams).slice(0, 2000)}`);
  assert.deepEqual(outside, [], 'nothing but the loopback fakes is asked');
  const found = lines.filter(l => l.startsWith('📊 Found'));
  assert.deepEqual(found, ['📊 Found 1 Release(s) on the indexers'], 'the search log line names the indexers only, its count once');

  // A later save writes none of them back, even when an old page still sends them.
  const { updateSettings } = await import(root + '/dist/config/index.js');
  updateSettings({ ...OLD_SERVICE });
  assert.deepEqual(Object.keys(diskConfig()).filter(k => k in OLD_SERVICE), [], 'a save writes none of them');
  report.status = 'pass';
  report.results = [{ name: 'an old config with a removed search service\'s settings starts, drops them and lists from its own indexer', status: 'pass' }];
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
