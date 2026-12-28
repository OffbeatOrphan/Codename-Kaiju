// The entry style, one of three ready-made ones, through the real server over HTTP (ui-world/world.mjs): the stream list's
// entries read in the saved style, a page's save changes it, and a style Codename: Kaiju doesn't have is refused in words
// with nothing changed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-ENTRY-STYLE-001', boundaries: ['A Newznab indexer on loopback that finds one release', ...UI_WORLD_BOUNDARIES], results: [] };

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
      entryStyle: 'releaseName',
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

    await step('a page\'s save of a style is saved', async () => {
      for (const style of ['detailed', 'compact', 'releaseName']) {
        const r = await put({ entryStyle: style });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.entryStyle, style);
        assert.equal(diskConfig().entryStyle, style);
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
