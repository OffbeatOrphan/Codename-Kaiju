// The addon carries Codename: Kaiju's names. Through the real server over HTTP (ui-world/world.mjs):
//  - the addon manifest is Codename: Kaiju's: its name, id and icon;
//  - the stream list's Play entry and the entries of a series share the binge group `codename-kaiju`.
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

try {
  const indexer = await listen((req, res) => {
    const t = new URL(req.url, 'http://127.0.0.1').searchParams.get('t');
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
    // The Head start off, so the stream list asks for the list only.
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
      assert.equal(m.name, 'Codename: Kaiju');
      assert.equal(m.id, 'com.codenamekaiju.addon');
      assert.match(m.logo, /\/icon-512\.png$/, 'Codename: Kaiju\'s icon, not upstream\'s');
      const logo = await fetch(m.logo);
      assert.equal(logo.status, 200);
      assert.equal(logo.headers.get('content-type'), 'image/png');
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
