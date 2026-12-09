// The entry style with an old config. The drag-to-build stream display is gone; an old
// custom layout loads as the nearest of the ready-made entry styles:
//  - one that showed the release's own name (its "clean titles" off) becomes Release name;
//  - any other becomes Detailed or Compact, whichever shows more nearly the same details.
// Through the real server over HTTP (ui-world/world.mjs): an old config loads with its style and without the old
// layout, on /api/config and on disk, and the stream list's entries read in that style; an old page's save of a
// layout is saved as its style; a style Codename: Kaiju doesn't have is refused in words with nothing changed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-ENTRY-STYLE-OLD-CONFIG-001', boundaries: ['A Newznab indexer on loopback that finds one release', ...UI_WORLD_BOUNDARIES], results: [] };

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};
const configFile = root + '/config/config.json';
const diskConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
const step = async (id, fn) => { await fn(); report.results.push({ id, status: 'pass' }); };

const RELEASE = 'Neon.Horizon.2025.2160p.BluRay.REMUX.HEVC.HDR10+.TrueHD.Atmos-GALAXY';

/** The old settings app's own default layout (ui/src/constants), with `change` applied. */
const oldLayout = (change = {}) => {
  const on = (id, prefix = '') => ({ id, label: id, enabled: true, prefix });
  const layout = {
    nameElements: ['healthBadge', 'resolution', 'quality'], seasonPackPrefix: '📦', regularPrefix: '🎬', cleanTitles: true,
    elements: {
      resolution: on('resolution'), quality: on('quality'), healthBadge: on('healthBadge'), cleanTitle: on('cleanTitle'),
      size: on('size', '💾'), codec: on('codec', '⚙️'), visualTag: on('visualTag', '🎨'), audioTag: on('audioTag', '🔊'),
      releaseGroup: on('releaseGroup', '🏴‍☠️'), indexer: on('indexer', '🗂️'), healthProviders: on('healthProviders', '📡'),
      edition: on('edition', '🏷️'), language: on('language', '🗣️'), age: on('age', '📅'), bitrate: { ...on('bitrate', '📊'), enabled: false },
    },
    lineGroups: [
      { id: 'title-line', elementIds: ['cleanTitle'], indent: false },
      { id: 'size-line', elementIds: ['edition', 'language'], indent: true },
      { id: 'tag-line', elementIds: ['codec', 'size'], indent: true },
      { id: 'edition-line', elementIds: ['visualTag', 'audioTag'], indent: true },
      { id: 'meta-line', elementIds: ['releaseGroup', 'indexer', 'age'], indent: true },
      { id: 'health-line', elementIds: ['healthProviders'], indent: true },
      { id: 'row-7', elementIds: ['bitrate'], indent: true },
    ],
  };
  return { ...layout, ...change };
};
// The old default with the release's own name in place of the clean title.
const OLD_RELEASE_NAME = oldLayout({ cleanTitles: false });
// A short layout: resolution and source on the left, one line of size, HDR and audio.
const OLD_SHORT = oldLayout({
  nameElements: ['resolution', 'quality'],
  lineGroups: [{ id: 'one', elementIds: ['size', 'visualTag', 'audioTag'], indent: false }],
});

try {
  const indexer = await listen((req, res) => {
    const t = new URL(req.url, 'http://127.0.0.1').searchParams.get('t');
    const items = t === 'movie' ? [RELEASE] : [];
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end('<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>'
      + `<newznab:response total="${items.length}" offset="0"/>`
      + items.map((title) => `<item><title>${title}</title><link>http://127.0.0.1:1/r.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
        + `<newznab:attr name="size" value="${5 * 1024 ** 3}"/><newznab:attr name="category" value="2040"/></item>`).join('')
      + '</channel></rss>');
  });
  const world = await createUiWorld({
    root,
    config: {
      streamDisplayConfig: OLD_RELEASE_NAME,
      indexers: [{ name: 'Old indexer', url: indexer + '/api', apiKey: 'synthetic-indexer-key', enabled: true,
        caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }],
    },
  });
  try {
    const user = await world.setupUser();
    const api = async (path, init = {}) => {
      const r = await fetch(world.base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
      return { status: r.status, json: await r.json().catch(() => null) };
    };
    const put = (body) => api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });

    await step('an old layout that showed the release\'s own name loads as Release name, without the old layout', async () => {
      const c = (await api('/api/config')).json;
      assert.equal(c.entryStyle, 'releaseName');
      assert.equal('streamDisplayConfig' in c, false);
      const d = diskConfig();
      assert.equal(d.entryStyle, 'releaseName');
      assert.equal('streamDisplayConfig' in d, false);
      assert.match(world.log(), /Entry style: the old custom layout is now the Release name style/);
    });

    await step('the stream list\'s entries read in that style', async () => {
      const r = await fetch(`${world.base}/${user.manifestKey}/stream/movie/tt9000001.json`, { signal: AbortSignal.timeout(60_000) });
      assert.equal(r.status, 200);
      const { streams } = await r.json();
      report.streams = streams;
      const entry = streams.find((s) => s.title?.includes('GALAXY') || s.description?.includes('GALAXY'));
      assert.ok(entry, 'the release is listed: ' + JSON.stringify(streams));
      assert.equal(entry.name, '4K');
      assert.equal(entry.title ?? entry.description, `${RELEASE}\n5 GB · Old indexer`);
    });

    await step('an old page\'s save of a layout is saved as its nearest style', async () => {
      for (const [layout, style] of [[oldLayout(), 'detailed'], [OLD_SHORT, 'compact'], [OLD_RELEASE_NAME, 'releaseName']]) {
        const r = await put({ streamDisplayConfig: layout });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.entryStyle, style);
        assert.equal(diskConfig().entryStyle, style);
        assert.equal('streamDisplayConfig' in diskConfig(), false);
      }
    });

    await step('a style Codename: Kaiju doesn\'t have is refused in words, with nothing changed', async () => {
      const before = diskConfig();
      const r = await put({ entryStyle: 'fancy', filters: before.filters ?? { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} } } });
      assert.equal(r.status, 400);
      assert.deepEqual(r.json, { error: 'Unknown entry style "fancy". Pick Detailed, Compact or Release name.' });
      assert.deepEqual(diskConfig(), before);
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
