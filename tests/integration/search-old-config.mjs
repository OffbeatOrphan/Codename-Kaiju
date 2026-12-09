// Search with nothing to set: the search switches are fixed at today's defaults and Zyclops is deleted. An old
// config holding every search switch (each set off its default) and Zyclops (its endpoint and an indexer routed
// through it) loads, loses them on disk, and searches the same fakes with the same results as a config that never
// had them: the indexer is asked directly, with the same queries, and the player gets the same stream list. An old
// config with the addon switched off (the old Dashboard's switch, gone) lists the same too.
// Each config runs in its own Codename: Kaiju process (parity/search-child.mjs), as a config is loaded once per start.
// The indexer, TVDB, Cinemeta and Zyclops are fakes on loopback.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createFakeTvdb, TVDB_KEY } from './parity/fake-tvdb.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-SEARCH-OLD-CONFIG-001', boundaries: ['Codename: Kaiju modules (dist/) in a child process per config, the stream list asked through the addon', 'Fake Newznab indexer, fake TVDB, fake Zyclops and a Cinemeta that names nothing, on loopback'], results: [] };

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

const SHOW = 'tt7000001', EPISODE = `${SHOW}:2:1`;
// What the fake indexer offers: the episode (asked by IMDb, twice under one link, plus a bare archive part), the
// episode by name, the season pack ("Lumon Days S02"), the series pack the multi-season query finds ("Lumon Days S01"),
// and a keyword pack that only a keyword query finds ("Lumon Days Complete").
const E01 = { title: 'Lumon.Days.S02E01.1080p.WEB-DL.H264-GRP', link: 'e01' };
const E01_AGAIN = { title: 'Lumon.Days.S02E01.1080p.WEB-DL.H264-GRP.REPOST', link: 'e01' };
const JUNK = { title: 'Lumon.Days.S02E01.1080p.WEB-DL.H264-GRP.part01.rar', link: 'junk' };
const BY_NAME = { title: 'Lumon.Days.S02E01.2160p.WEB-DL.H265-ABC', link: 'byname' };
const SEASON_PACK = { title: 'Lumon.Days.S02.1080p.WEB-DL.H264-PACK', link: 'season' };
const SERIES_PACK = { title: 'Lumon.Days.S01-S02.1080p.WEB-DL.H264-ALL', link: 'series' };
const KEYWORD_PACK = { title: 'Lumon.Days.Complete.Series.1080p.WEB-DL.H264-KW', link: 'keyword' };

try {
  const asked = []; // every query the indexer got, in a stable form
  const indexer = await listen((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.searchParams;
    const t = p.get('t'), q = p.get('q') ?? '';
    if (u.pathname !== '/api' || !t) { res.writeHead(404); return res.end(); }
    asked.push([t, p.get('imdbid'), p.get('season'), p.get('ep'), q, p.get('offset') ?? '0'].join(' '));
    let items = [];
    if (p.get('offset') && p.get('offset') !== '0') items = [];
    else if (t === 'tvsearch' && p.get('imdbid')) items = [E01, E01_AGAIN, JUNK];
    else if (/S02E01/i.test(q)) items = [BY_NAME];
    else if (/Complete/i.test(q)) items = [KEYWORD_PACK];
    else if (/ S01$/.test(q)) items = [SERIES_PACK];
    else if (/ S02$/.test(q)) items = [SEASON_PACK];
    res.setHeader('Content-Type', 'application/xml');
    res.end(`<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="${items.length}" offset="0"/>`
      + items.map(i => `<item><title>${xml(i.title)}</title><link>http://127.0.0.1:1/${i.link}.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
        + `<newznab:attr name="size" value="4000000000"/><newznab:attr name="category" value="5040"/></item>`).join('') + '</channel></rss>');
  });
  const zyclopsAsked = [];
  const zyclops = await listen((req, res) => { zyclopsAsked.push(req.url); res.writeHead(500); res.end(); });
  const tvdb = await createFakeTvdb(listen);
  tvdb.addShow(SHOW, 'Lumon Days', [1, 2].flatMap(season => [1, 2, 3].map(episode => ({ season, episode, aired: `202${season}-01-0${episode}` }))));
  const cinemeta = await listen((req, res) => { res.writeHead(404); res.end(); });

  const caps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'season', 'ep'] };
  const base = { cacheEnabled: true, cacheTTL: 9000, play: { enabled: false } };
  const fresh = { ...base, searchConfig: { tvdbApiKey: TVDB_KEY },
    indexers: [{ name: 'Fake', url: indexer + '/api', apiKey: 'synthetic-indexer-key', enabled: true, caps }] };
  // Every search switch off its default, the dead anime title switch, and Zyclops on the indexer.
  const OLD_SWITCHES = { includeSeasonPacks: false, seasonPackPagination: false, seasonPackAdditionalPages: 4, skipAnimeTitleResolve: true,
    urlDedup: false, junkFilter: false, cacheEmptyResults: false, absoluteEpisodeFallback: false, parallelAlternateTitleSearch: true,
    tvdbPreferEnglishTitle: false, aliasTitleFallback: false, includeMultiSeasonPacks: false, seriesPackKeywords: ['Complete'],
    seriesPackPagination: false, seriesPackAdditionalPages: 3 };
  const ZYCLOPS = { enabled: true, backbone: ['omicron'], providerHosts: 'news.example', showUnknown: true, singleIp: false };
  const old = { ...base, includeSeasonPacks: false, zyclopsEndpoint: zyclops, searchConfig: { tvdbApiKey: TVDB_KEY, ...OLD_SWITCHES },
    indexers: [{ ...fresh.indexers[0], zyclops: ZYCLOPS }] };

  /** Start Codename: Kaiju on this config, ask for the episode's stream list; what the indexer was asked and what came back. */
  const search = async config => {
    fs.mkdirSync(root + '/config', { recursive: true });
    fs.rmSync(root + '/config', { recursive: true, force: true });
    fs.mkdirSync(root + '/config', { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    asked.length = 0;
    const child = spawn(process.execPath, [root + '/parity/search-child.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FAKE_TVDB: tvdb.url, FAKE_CINEMETA: cinemeta, EPISODE } });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const code = await new Promise(r => child.once('exit', r));
    const line = out.split('\n').find(l => l.startsWith('SEARCH CHILD RESULT '));
    assert.ok(code === 0 && line, `the search ran (exit ${code}):\n${out.slice(-3000)}`);
    return { asked: [...asked].sort(), ...JSON.parse(line.slice('SEARCH CHILD RESULT '.length)), out };
  };

  const before = await search(fresh);
  const after = await search(old);
  report.asked = { fresh: before.asked, old: after.asked };
  report.streams = { fresh: before.streams, old: after.streams };

  assert.deepEqual(zyclopsAsked, [], 'Zyclops is never asked');
  assert.deepEqual(after.asked, before.asked, 'the indexer is asked the same queries');
  assert.deepEqual(after.streams, before.streams, 'the player gets the same stream list');
  report.results.push({ id: 'an old config with search switches and Zyclops searches as a fresh one', status: 'pass' });

  // Today's defaults: the season pack and multi-season queries go out, no keyword query; one link is listed once,
  // the bare archive part is dropped. (An old config upgraded from before series packs had them off.)
  const titles = before.streams.map(s => s.join('\n')).join('\n');
  assert.ok(before.asked.some(a => / Lumon Days S02 /.test(a + ' ')), `the season pack is asked for: ${before.asked.join(' | ')}`);
  assert.ok(before.asked.some(a => / Lumon Days S01 /.test(a + ' ')), `the multi-season packs are asked for: ${before.asked.join(' | ')}`);
  assert.ok(!before.asked.some(a => /Complete/.test(a)), 'no keyword pack query');
  assert.match(titles, /PACK/, 'the season pack is listed');
  assert.match(titles, /ALL/, 'the series pack is listed');
  assert.doesNotMatch(titles, /REPOST/, 'a second result under the same link is dropped');
  assert.doesNotMatch(titles, /part01/, 'the bare archive part is dropped');
  report.results.push({ id: 'the search switches act at today\'s defaults', status: 'pass' });

  const d = diskConfig();
  assert.deepEqual(d.searchConfig, { tvdbApiKey: TVDB_KEY }, 'the switches are gone from disk; the TVDB key stays');
  assert.equal('includeSeasonPacks' in d, false);
  assert.equal('zyclopsEndpoint' in d, false);
  assert.equal('zyclops' in d.indexers[0], false);
  assert.equal(d.indexers[0].url, indexer + '/api');
  report.results.push({ id: 'the old config loses the search switches and Zyclops on disk', status: 'pass' });

  // The old Dashboard's "Addon" switch is gone and nothing in the app sets it again, so an old config with the
  // addon switched off would empty every list for good. The setting goes like the other deleted ones.
  const off = await search({ ...fresh, addonEnabled: false });
  assert.deepEqual(off.streams, before.streams, 'the player gets the same stream list');
  assert.doesNotMatch(off.out, /Addon is disabled/);
  assert.equal('addonEnabled' in diskConfig(), false, 'gone from disk');
  report.results.push({ id: 'an old config with the addon switched off lists as a fresh one and loses the switch', status: 'pass' });

  // Auto-play is always on, every entry and the Play entry with the same binge tag, whatever an old config says.
  for (const autoPlay of [{ enabled: false, method: 'firstFile', attributes: [] }, { enabled: true, method: 'matchingFile', attributes: ['resolution'] }]) {
    const r = await search({ ...fresh, autoPlay });
    assert.deepEqual(r.streams, before.streams, 'the player gets the same stream list');
    assert.ok(r.streams.length > 1 && r.streams[0][0] === 'Pulse Hunt', 'the Play entry above the entries');
    assert.deepEqual(r.binge, r.streams.map(() => 'codename-kaiju'), JSON.stringify(autoPlay));
    assert.equal('autoPlay' in diskConfig(), false, 'gone from disk');
  }
  report.results.push({ id: 'an old config with auto-play off or another method gets the one binge tag and loses the setting', status: 'pass' });
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  servers.forEach(s => { s.closeAllConnections?.(); s.close(); });
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
