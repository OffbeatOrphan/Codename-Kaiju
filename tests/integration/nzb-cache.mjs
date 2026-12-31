// The kept NZBs, in the real Codename: Kaiju server: a film played again after a restart costs no download, and Clear cache
// removes them. What was remembered of its Sources is taken away while the app is off, so that the second play needs the
// NZB again. The indexer, the title service and the Yamata Reactor are fakes on loopback.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-NZB-CACHE-001', boundaries: [...UI_WORLD_BOUNDARIES, 'A fake Newznab indexer and a fake Cinemeta'] };

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};
const FILM = 'tt99900033', TAG = 'kept', TITLE = 'Quokkazilla.Returns.2023.1080p.WEB-DL.x264-KEPT';
const FOLDER = `${root}/config/nzb-cache`;

let world;
try {
  const capture = (f) => JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/${f}`, 'utf8'));
  const show = fs.readdirSync(`${root}/fixtures/cinemeta`).find((f) => /^(series|show)-.*\.json$/.test(f));
  const cinemeta = await createFakeCinemeta(listen, capture('movie-tt7286456.json'), capture(show));
  cinemeta.add(FILM, { name: 'Quokkazilla Returns', year: '2023' });
  const indexer = await createReleaseIndexer(listen);
  world = await createUiWorld({ root, redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url } });
  const { base, backend, news } = world;
  backend.useNews(news);
  const link = `${backend.addMovie(TAG, TITLE, Buffer.from('synthetic bytes of the film'))}?t=get&apikey=marked-link-key`;
  indexer.offer([{ title: TITLE, size: 8 * 1024 ** 3, link }]);
  const user = await world.setupUser();
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` }, body: JSON.stringify(body) });
    const text = await r.text();
    assert.equal(r.status, 200, text);
    return JSON.parse(text);
  };
  await post('/api/indexers/add', { name: 'Release indexer', url: indexer.url, apiKey: 'marked-indexer-key' });

  const downloads = () => backend.grabs.filter((g) => g.tag === TAG).length;
  const play = async () => {
    const { streams } = await fetch(`${base}/stremio/${user.manifestKey}/stream/movie/${FILM}.json`).then((r) => r.json());
    assert.ok(streams.length > 0, 'the film is listed');
    const r = await fetch(streams.at(-1).url, { headers: { Range: 'bytes=0-' } });
    assert.ok(r.ok, `it plays: ${r.status}`);
    assert.equal(await r.text(), 'synthetic bytes of the film');
  };
  /** The app off, with nothing prepared or remembered of the film's Sources, and on again. What is still prepared
   *  would play without its NZB. */
  const nextDay = async () => {
    backend.forgetPrepared();
    await world.kill();
    for (const file of ['healthy-nzbs.json', 'dead-nzbs.json', 'search-memory.json']) fs.rmSync(`${root}/config/${file}`, { force: true });
    await world.restart();
  };

  await play();
  assert.equal(downloads(), 1);
  for (const end = Date.now() + 10_000; !(fs.existsSync(FOLDER) && fs.readdirSync(FOLDER).some((f) => /^[0-9a-f]{64}\.nzb$/.test(f))); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, 'the NZB is on disk');
  await nextDay();
  const prepares = backend.prepares.length;
  await play();
  assert.ok(backend.prepares.length > prepares, 'the Reactor was given the NZB again');
  assert.equal(downloads(), 1, 'no second download');

  const cleared = await post('/api/status/clear-cache', {});
  assert.equal(cleared.cleared.nzb.files, 1, JSON.stringify(cleared));
  assert.deepEqual(fs.readdirSync(FOLDER), []);
  await nextDay();
  await play();
  assert.equal(downloads(), 2, 'cleared, so downloaded again');
  assert.doesNotMatch(world.log(), /marked-link-key|marked-indexer-key/);
  report.status = 'pass';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), log: world?.log().slice(-6000) });
} finally {
  await world?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
