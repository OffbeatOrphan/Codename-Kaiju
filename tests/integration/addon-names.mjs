// The addon carries Codename: Kaiju's names. Through the real server over HTTP (ui-world/world.mjs):
//  - the addon manifest is Codename: Kaiju's: its name, id and icon;
//  - the stream list's Play entry and the entries of a series share the binge group `codename-kaiju`;
//  - an episode id sent URL-encoded, as a Player sends it (`tt9000002%3A1%3A3`), is decoded exactly once.
// Upstream's old names in a config or env are no longer read; the upstream guard refuses upstream's names in
// every file the manifest and the stream list are built from (`npm run check:upstream`, the built output too).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-ADDON-NAMES-001', boundaries: ['A Newznab indexer on loopback that finds one release', ...UI_WORLD_BOUNDARIES], results: [] };

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};
const step = async (id, fn) => { await fn(); report.results.push({ id, status: 'pass' }); };

const MOVIE = 'Neon.Horizon.2025.1080p.WEB-DL.x264-GALAXY';
const EPISODE = 'Night.Harbour.S01E02.1080p.WEB-DL.x264-GALAXY';
/** Each TV search the indexer was asked, as `imdbid season ep`. */
const tvAsks = [];

try {
  const indexer = await listen((req, res) => {
    const q = new URL(req.url, 'http://127.0.0.1').searchParams, t = q.get('t');
    if (t === 'tvsearch') tvAsks.push(`${q.get('imdbid')} ${q.get('season')} ${q.get('ep')}`);
    const items = t === 'movie' ? [MOVIE] : t === 'tvsearch' ? [EPISODE] : [];
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end('<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>'
      + `<newznab:response total="${items.length}" offset="0"/>`
      + items.map((title) => `<item><title>${title}</title><link>http://127.0.0.1:1/r.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
        + `<newznab:attr name="size" value="${2 * 1024 ** 3}"/><newznab:attr name="category" value="${t === 'movie' ? 2040 : 5040}"/></item>`).join('')
      + '</channel></rss>');
  });
  const world = await createUiWorld({
    root,
    // The Ambush off, so the stream list asks for the list only.
    config: {
      headStartMigrated: true,
      play: { whenToResolve: 'on-tile-selection' },
      indexers: [{ name: 'Indexer', url: indexer + '/api', apiKey: 'synthetic-indexer-key', enabled: true,
        caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'season', 'ep'] } }],
    },
  });
  try {
    const user = await world.setupUser();

    await step('the addon manifest is Codename: Kaiju\'s: its name, id and icon', async () => {
      const r = await fetch(`${world.base}/${user.manifestKey}/manifest.json`);
      assert.equal(r.status, 200);
      const m = await r.json();
      report.manifest = m;
      assert.equal(m.name, 'Codename: Kaiju · King of the Kaiju');
      assert.equal(m.id, 'com.codenamekaiju.addon');
      assert.match(m.logo, /\/icon-512\.png$/, 'Codename: Kaiju\'s icon, not upstream\'s');
      const logo = await fetch(m.logo);
      assert.equal(logo.status, 200);
      assert.equal(logo.headers.get('content-type'), 'image/png');
    });

    await step('Stremio Configure redirects valid install keys to / without leaking the key and rejects invalid keys with 404', async () => {
      for (const path of [`/stremio/${user.manifestKey}/configure`, `/${user.manifestKey}/configure`]) {
        const r = await fetch(`${world.base}${path}`, { redirect: 'manual' });
        const body = await r.text();
        assert.equal(r.status, 302, path);
        assert.equal(r.headers.get('location'), '/', path);
        assert.equal(r.headers.get('referrer-policy'), 'no-referrer', path);
        assert.equal(r.headers.get('cache-control'), 'no-cache, no-store, must-revalidate', path);
        assert.equal(r.headers.get('access-control-allow-origin'), null, path);
        assert.ok(!body.includes(user.manifestKey), `${path} body must not echo install key`);
      }
      for (const path of ['/stremio/00000000-0000-4000-8000-000000000000/configure', '/00000000-0000-4000-8000-000000000000/configure']) {
        const r = await fetch(`${world.base}${path}`, { redirect: 'manual' });
        assert.equal(r.status, 404, path);
        assert.equal(r.headers.get('location'), null, path);
        assert.deepEqual(await r.json(), { error: 'Not found' }, path);
      }
    });

    await step('/health reports animeDbLoaded: false when anime databases could not load', async () => {
      const r = await fetch(`${world.base}/health`);
      assert.equal(r.status, 200);
      const health = await r.json();
      assert.equal(health.status, 'ok');
      assert.equal(health.animeDbLoaded, false);
      assert.equal(health.animeDbMappings, 0);
    });

    await step('a series\' Play entry and its entries share the binge group codename-kaiju', async () => {
      const r = await fetch(`${world.base}/${user.manifestKey}/stream/series/tt9000002:1:2.json`, { signal: AbortSignal.timeout(60_000) });
      assert.equal(r.status, 200);
      const { streams } = await r.json();
      report.streams = streams;
      assert.ok(streams.length >= 2, 'the Play entry above the episode: ' + JSON.stringify(streams));
      assert.equal(streams[0].name, 'Pulse Hunt');
      assert.equal(streams[0].title, 'Codename: Kaiju plays the first Source with a pulse');
      for (const s of streams) assert.equal(s.behaviorHints?.bingeGroup, 'codename-kaiju', `${s.name}: ${JSON.stringify(s.behaviorHints)}`);
    });

    await step('an episode id sent URL-encoded is decoded exactly once', async () => {
      tvAsks.length = 0;
      const once = await fetch(`${world.base}/${user.manifestKey}/stream/series/tt9000002%3A1%3A3.json`, { signal: AbortSignal.timeout(60_000) });
      assert.equal(once.status, 200);
      assert.ok(tvAsks.includes('9000002 1 3'), 'the indexer was asked for S01E03: ' + JSON.stringify(tvAsks));
      tvAsks.length = 0;
      const twice = await fetch(`${world.base}/stremio/${user.manifestKey}/stream/series/tt9000002%253A1%253A4.json`, { signal: AbortSignal.timeout(60_000) });
      assert.equal(twice.status, 200);
      assert.ok(!tvAsks.some((a) => / 1 4$/.test(a)), '%253A is %3A after one decode, never an episode: ' + JSON.stringify(tvAsks));
    });

    await step('a film\'s Play entry has the binge group and its entries none', async () => {
      const r = await fetch(`${world.base}/${user.manifestKey}/stream/movie/tt9000001.json`, { signal: AbortSignal.timeout(60_000) });
      const { streams } = await r.json();
      assert.deepEqual(streams.map((s) => s.behaviorHints?.bingeGroup), ['codename-kaiju', undefined], JSON.stringify(streams));
    });
  } finally {
    await world.stop();
  }
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  servers.forEach((s) => { s.closeAllConnections?.(); s.close(); });
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
