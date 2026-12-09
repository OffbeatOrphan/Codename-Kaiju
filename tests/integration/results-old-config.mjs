// The Results settings with an old config. An old config holds movie and TV overrides,
// regex and SEL rules and every other filter setting beside its main three (which resolutions to show, what to prefer
// in order, entries per resolution), and the old remake and multi-episode switches:
//  - the stream list it gets through the addon follows the main three only (Codename: Kaiju in a child process per config,
//    parity/search-child.mjs, against a fake indexer and fake TVDB on loopback);
//  - through the real server over HTTP (ui-world/world.mjs), it loads with the main three kept and the rest gone from
//    /api/config and from disk, an old page's save carrying all of them keeps the three and loses the rest, a save
//    the page could not have sent is refused in words with nothing changed, and the rules routes are gone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createFakeTvdb, TVDB_KEY } from './parity/fake-tvdb.mjs';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-RESULTS-OLD-CONFIG-001', boundaries: ['Codename: Kaiju modules (dist/) in a child process, the stream list asked through the addon; fake Newznab indexer, fake TVDB and a Cinemeta that names nothing, on loopback', ...UI_WORLD_BOUNDARIES], results: [] };

const servers = [];
const listen = async handler => {
  const s = http.createServer(handler);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};
const configFile = root + '/config/config.json';
const diskConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
const xml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const step = async (id, fn) => { await fn(); report.results.push({ id, status: 'pass' }); };

const SHOW = 'tt7000002', EPISODE = `${SHOW}:1:1`;
const GB = 1e9;
// What the fake indexer finds for the episode; each release's tag is its release group, which its entry shows.
const FOUND = [
  { title: 'Kelp.Town.S01E01.2160p.WEB-DL.HDR.H265-UHD', size: 12 * GB },
  { title: 'Kelp.Town.S01E01.1080p.BluRay.REMUX.H264-REMUX', size: 18 * GB },
  { title: 'Kelp.Town.S01E01.1080p.WEB-DL.x265-XGRP', size: 5 * GB },
  { title: 'Kelp.Town.S01E01.1080p.WEB-DL.H264-SMALL', size: 2 * GB },
  { title: 'Kelp.Town.S01E01.720p.WEB-DL.H264-HD', size: 1 * GB },
  { title: 'Kelp.Town.S01E01E02.1080p.WEB-DL.H264-DOUBLE', size: 3 * GB },
  // Disc images, the biggest of all: always dropped (a fixed filter), never listed.
  { title: 'Kelp.Town.S01E01.COMPLETE.UHD.BLURAY-DISCA', size: 60 * GB },
  { title: 'Kelp.Town.S01E01.2160p.BDMV.HEVC-DISCB', size: 50 * GB },
  { title: 'Kelp.Town.S01E01.1080p.BD50.AVC-DISCC', size: 45 * GB },
  { title: 'Kelp.Town.S01E01.1080p.BluRay.ISO-DISCD', size: 40 * GB },
];
const TAGS = FOUND.map(f => f.title.split('-').pop());

// The main three: size first, 720p hidden, three per resolution.
const MAIN = { sortOrder: ['size', 'quality', 'videoTag', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '720p': false } }, maxStreamsPerResolution: 3 };
// Everything else an old page wrote beside them, each set so that, if it still acted, the list would differ.
const OLD_FILTERS = {
  sortOrder: ['regexScore', 'size', 'encode', 'quality', 'videoTag', 'seScore', 'visualTag', 'audioTag', 'language', 'edition'],
  enabledSorts: { regexScore: true, size: true, encode: true, quality: true, videoTag: true, seScore: true, visualTag: true, audioTag: true, language: false, edition: false },
  sortDirections: { size: 'desc' },
  enabledPriorities: { resolution: { '720p': false, '4k': true }, video: { 'BluRay REMUX': false }, encode: { hevc: false }, visualTag: { '3D': false }, audioTag: {}, language: {}, edition: {} },
  maxFileSize: 10 * GB, minFileSize: 1, maxStreams: 2, maxStreamsPerQuality: 1, maxStreamsPerResolution: 3, maxSeasonPacks: 1,
  resolutionPriority: ['1080p', '4k', '1440p', '720p', 'Unknown', '576p', '540p', '480p', '360p', '240p', '144p'],
  encodePriority: ['avc', 'hevc'], preferSeasonPacks: true, preferNonStandardEdition: true, enableRemakeFiltering: false, allowMultiEpisodeFiles: false,
  rules: {
    rankedRegexPatterns: [{ id: 'r1', name: 'No x265', pattern: 'x265', score: 0, mode: 'drop' }, { id: 'r2', name: 'Small first', pattern: 'SMALL', score: 5000, mode: 'score' }],
    rankedStreamExpressions: [{ id: 's1', name: 'Small', expression: 'size < 3GB', score: 9000 }],
    remoteRankedRegexUrls: ['https://rules.example/regex.json'], remoteRankedStreamExpressionUrls: [],
  },
};
const OLD = {
  filters: OLD_FILTERS,
  movieFilters: { ...OLD_FILTERS, maxStreamsPerResolution: 1 },
  tvFilters: { ...OLD_FILTERS, enabledPriorities: { resolution: { '1080p': false } } },
};

try {
  await step('an old config lists by its main three settings only', async () => {
    const indexer = await listen((req, res) => {
      const p = new URL(req.url, 'http://127.0.0.1').searchParams;
      const items = p.get('t') === 'tvsearch' && p.get('imdbid') && (p.get('offset') ?? '0') === '0' ? FOUND : [];
      res.setHeader('Content-Type', 'application/xml');
      res.end(`<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="${items.length}" offset="0"/>`
        + items.map((i, n) => `<item><title>${xml(i.title)}</title><link>http://127.0.0.1:1/r${n}.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
          + `<newznab:attr name="size" value="${i.size}"/><newznab:attr name="category" value="5040"/></item>`).join('') + '</channel></rss>');
    });
    const tvdb = await createFakeTvdb(listen);
    tvdb.addShow(SHOW, 'Kelp Town', [1, 2, 3].map(episode => ({ season: 1, episode, aired: `2024-01-0${episode}` })));
    const cinemeta = await listen((req, res) => { res.writeHead(404); res.end(); });
    const caps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'season', 'ep'] };
    const config = { cacheEnabled: false, play: { enabled: false },
      searchConfig: { tvdbApiKey: TVDB_KEY, enableRemakeFiltering: false, allowMultiEpisodeFiles: false },
      indexers: [{ name: 'Fake', url: indexer + '/api', apiKey: 'synthetic-indexer-key', enabled: true, caps }], ...OLD };
    fs.rmSync(root + '/config', { recursive: true, force: true });
    fs.mkdirSync(root + '/config', { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    const child = spawn(process.execPath, [root + '/parity/search-child.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FAKE_TVDB: tvdb.url, FAKE_CINEMETA: cinemeta, EPISODE } });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const code = await new Promise(r => child.once('exit', r));
    const line = out.split('\n').find(l => l.startsWith('SEARCH CHILD RESULT '));
    assert.ok(code === 0 && line, `the search ran (exit ${code}):\n${out.slice(-3000)}`);
    const streams = JSON.parse(line.slice('SEARCH CHILD RESULT '.length)).streams;
    report.streams = streams;
    const listed = streams.map(s => TAGS.find(t => s.join('\n').includes(`🏴‍☠️ ${t} `))).filter(Boolean);
    // Biggest first; 720p hidden; at most three 1080p (SMALL is the fourth); the x265 (XGRP) the old rules and encode filter
    // dropped is listed, so is the multi-episode file; the TV override's hidden 1080p and the old size cap don't act;
    // no disc image reaches the list, though each is bigger than all the rest.
    assert.deepEqual(listed, ['REMUX', 'UHD', 'XGRP', 'DOUBLE']);
    const d = diskConfig();
    assert.deepEqual(d.filters, MAIN, 'on disk: the main three only');
    assert.equal('movieFilters' in d, false);
    assert.equal('tvFilters' in d, false);
    assert.deepEqual(d.searchConfig, { tvdbApiKey: TVDB_KEY }, 'the old remake and multi-episode switches are gone');
  });

  const world = await createUiWorld({ root, config: OLD });
  try {
    const user = await world.setupUser();
    const api = async (path, init = {}) => {
      const r = await fetch(world.base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
      return { status: r.status, json: await r.json().catch(() => null) };
    };

    await step('through the real server, an old config loads with its main three kept and the rest gone', async () => {
      const c = (await api('/api/config')).json;
      assert.deepEqual(c.filters, MAIN);
      assert.equal('movieFilters' in c, false);
      assert.equal('tvFilters' in c, false);
      assert.deepEqual(diskConfig().filters, MAIN);
      assert.match(world.log(), /Results settings: kept the resolutions, the prefer order and the entries per resolution/);
    });

    await step('an old page\'s save carrying every deleted setting keeps the three and loses the rest', async () => {
      const sent = { ...OLD_FILTERS, sortOrder: ['quality', 'regexScore', 'audioTag', 'size', 'videoTag', 'visualTag'], maxStreamsPerResolution: 5 };
      const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ filters: sent, movieFilters: OLD.movieFilters, tvFilters: OLD.tvFilters }) });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const want = { sortOrder: ['quality', 'audioTag', 'size', 'videoTag', 'visualTag'], enabledPriorities: { resolution: { '720p': false } }, maxStreamsPerResolution: 5 };
      assert.deepEqual(r.json.filters, want);
      assert.equal('movieFilters' in r.json, false);
      const d = diskConfig();
      assert.deepEqual(d.filters, want);
      assert.equal('movieFilters' in d, false);
      assert.equal('tvFilters' in d, false);
    });

    await step('a save the page could not have sent is refused in words, with nothing changed', async () => {
      const before = diskConfig();
      const all = Object.fromEntries(['4k', '1440p', '1080p', '720p', 'Unknown', '576p', '540p', '480p', '360p', '240p', '144p'].map(x => [x, false]));
      const r = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ cacheTTL: 12345, filters: { sortOrder: MAIN.sortOrder, enabledPriorities: { resolution: all } } }) });
      assert.equal(r.status, 400);
      assert.deepEqual(r.json, { error: 'Show at least one resolution.' });
      assert.deepEqual(diskConfig(), before, 'nothing saved, not even the other setting it carried');
      assert.notEqual((await api('/api/config')).json.cacheTTL, 12345);
    });

    await step('the regex and SEL rules routes are gone', async () => {
      for (const path of ['/api/rules/import', '/api/rules/preview']) {
        const r = await api(path, { method: 'POST', body: JSON.stringify({ content: '[]' }) });
        assert.equal(r.status, 404, path);
      }
    });
  } finally {
    await world.stop();
  }

  // The old settings app's "Max Streams Per Resolution" had no top; the Results page offers 1 to 50. A saved 100 loads
  // as 50, so it never makes a Results change unsavable.
  const big = await createUiWorld({ root, config: { filters: { sortOrder: MAIN.sortOrder, enabledPriorities: { resolution: {} }, maxStreamsPerResolution: 100 } } });
  try {
    await step('an old limit above 50 loads as 50, and a save from the Results page then goes through', async () => {
      const login = await (await fetch(big.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'viewer', password: 'synthetic-password' }) })).json();
      const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };
      const loaded = (await (await fetch(big.base + '/api/config', { headers: auth })).json()).filters;
      assert.equal(loaded.maxStreamsPerResolution, 50, 'loaded as the page\'s top');
      assert.equal(diskConfig().filters.maxStreamsPerResolution, 50);
      // The page sends back what it loaded, with one resolution hidden.
      const r = await fetch(big.base + '/api/settings', { method: 'PUT', headers: auth,
        body: JSON.stringify({ filters: { ...loaded, enabledPriorities: { resolution: { '720p': false } } } }) });
      assert.equal(r.status, 200, await r.text());
      assert.deepEqual(diskConfig().filters.enabledPriorities, { resolution: { '720p': false } });
    });
  } finally {
    await big.stop();
  }
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  servers.forEach(s => { s.closeAllConnections?.(); s.close(); });
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
