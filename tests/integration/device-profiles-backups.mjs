// Device profiles share one search and its cache; the backup indexers are asked for a profile the cached answer leaves
// with no sure Source, as a first search asks them when it finds nothing sure. The real Codename: Kaiju server
// (ui-world/world.mjs) with its fakes on loopback, two Newznab indexers (the main one offering the film in 4K only, the
// other in 1080p) and a fake Cinemeta naming it. A Player is a plain HTTP client asking the list through a profile's link:
//  - the laptop (the default, 4K shown) asks first: the main indexer's 4K is sure, so the backup is not asked; its list
//    asked again comes from the cache and asks no backup;
//  - the TV (4K hidden) asks next: its list from the cache holds no sure Source, so the backup alone is asked (the main
//    indexer is not searched again), its 1080p is listed and Pulse Hunt plays it; its answer joins the cache, so the
//    laptop's next list has it with nothing asked again;
//  - with no indexer a backup, or every one a backup (all asked at once by the first search), the TV's list from the
//    cache asks nothing more and is served as it is.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';
import { assertBytes } from './parity/bytes.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-DEVICE-PROFILES-BACKUPS-001',
  boundaries: [...UI_WORLD_BOUNDARIES.slice(0, 2), 'Two fake Newznab indexers (one in 4K only, the other in 1080p) and a fake Cinemeta naming the film',
    'A Player: plain HTTP requests to a profile\'s install link'],
  results: [],
};

let failed = false;
const step = async (id, fn) => {
  const started = Date.now();
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};

const FILM = 'tt6718170';
const GB = 1024 ** 3;
const NAME = 'The.Super.Mario.Bros.Movie.2023';
const UHD = { tag: 'bkuhd', title: `${NAME}.2160p.UHD.BluRay.x265-BKUHD`, size: 30 * GB };
const FHD = { tag: 'bkfhd', title: `${NAME}.1080p.BluRay.x264-BKFHD`, size: 12 * GB };
const DEFAULTS = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} } };
/** The TV: 4K and 1440p left out. */
const TV = { sortOrder: DEFAULTS.sortOrder, enabledPriorities: { resolution: { '4k': false, '1440p': false } } };
const media = (tag) => Buffer.from(`synthetic device-profile backup bytes ${tag}`);
const sourceOf = (stream) => JSON.parse(Buffer.from(new URL(stream.url).searchParams.get('t'), 'base64url').toString()).title;
const tagsOf = (streams) => streams.slice(1).map((s) => [UHD, FHD].find((x) => x.title === sourceOf(s))?.tag);

const main = await createReleaseIndexer(listen);
const second = await createReleaseIndexer(listen);
const cinemeta = await createFakeCinemeta(listen, JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/movie-tt7286456.json`, 'utf8')));
cinemeta.add(FILM, { name: 'The Super Mario Bros. Movie', year: '2023' });
const caps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] };

let world;
/** A fresh Codename: Kaiju with these two indexers (`backup`: each one's Backup switch), a signed-in user and a TV
 *  profile with 4K hidden. The second indexer offers `secondOffers`. */
async function start({ mainBackup, secondBackup, secondOffers }) {
  await world?.stop();
  fs.rmSync(root + '/config', { recursive: true, force: true });
  world = await createUiWorld({
    root,
    config: {
      indexers: [
        { name: 'Main indexer', url: main.url, apiKey: 'synthetic-indexer-key', enabled: true, backup: mainBackup, caps },
        { name: 'Second indexer', url: second.url, apiKey: 'synthetic-second-key', enabled: true, backup: secondBackup, caps },
      ],
      filters: DEFAULTS,
    },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
  });
  world.backend.useNews(world.news);
  main.offer([{ ...UHD, link: world.backend.addMovie(UHD.tag, UHD.title, media(UHD.tag)) }]);
  second.offer(secondOffers.map((s) => ({ ...s, link: world.backend.addMovie(s.tag, s.title, media(s.tag)) })));
  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(world.base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const tv = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Mom\'s TV' }) })).json;
  assert.equal((await api(`/api/profiles/${tv.key}`, { method: 'PUT', body: JSON.stringify({ filters: TV }) })).status, 200);
  const list = async (key) => {
    const r = await fetch(`${world.base}/stremio/${key}/stream/movie/${FILM}.json`);
    assert.equal(r.status, 200, `the list through /stremio/${key}`);
    return (await r.json()).streams;
  };
  return { laptop: user.manifestKey, tv: tv.key, list };
}
/** How many searches each indexer was asked so far. */
const asked = () => [main.searches.length, second.searches.length];

try {
  let p = await start({ mainBackup: false, secondBackup: true, secondOffers: [FHD] });
  await step('the laptop asks first: the main indexer\'s 4K is sure, so the backup is not asked; its list again, from the cache, asks no backup either', async () => {
    assert.deepEqual(tagsOf(await p.list(p.laptop)), ['bkuhd']);
    const [m, s] = asked();
    assert.ok(m > 0, 'the main indexer was searched');
    assert.equal(s, 0, 'the backup was not asked');
    assert.deepEqual(tagsOf(await p.list(p.laptop)), ['bkuhd']);
    assert.deepEqual(asked(), [m, 0], 'a list from the cache with a sure Source asks nothing');
  });

  await step('the TV, with 4K hidden, asks next: from the cache it has no sure Source, so the backup alone is asked, its 1080p listed, and Pulse Hunt plays it', async () => {
    const [m] = asked();
    const streams = await p.list(p.tv);
    assert.deepEqual(tagsOf(streams), ['bkfhd'], 'the backup\'s 1080p');
    assert.equal(asked()[0], m, 'the main indexer was not searched again');
    assert.ok(asked()[1] > 0, 'the backup was asked');
    const r = await fetch(streams[0].url);
    assert.equal(r.status, 200, 'Pulse Hunt answers with a video');
    assertBytes(Buffer.from(await r.arrayBuffer()), media(FHD.tag), 'Pulse Hunt played the backup\'s 1080p');
  });

  await step('the backup\'s answer joins the shared cache: the laptop\'s and the TV\'s next lists have it, with nothing asked again', async () => {
    const before = asked();
    assert.deepEqual(tagsOf(await p.list(p.laptop)), ['bkuhd', 'bkfhd']);
    assert.deepEqual(tagsOf(await p.list(p.tv)), ['bkfhd']);
    assert.deepEqual(asked(), before);
  });

  for (const [what, backups] of [['no indexer is a backup', [false, false]], ['every indexer is a backup, all asked at once by the first search', [true, true]]]) {
    failed = false;
    p = await start({ mainBackup: backups[0], secondBackup: backups[1], secondOffers: [] });
    await step(`${what}: the TV's list from the cache, with no sure Source, asks nothing more and is served as it is`, async () => {
      assert.deepEqual(tagsOf(await p.list(p.laptop)), ['bkuhd']);
      const before = asked();
      assert.ok(before[0] > 0 && before[1] > 0, `both indexers were asked by the first search: ${before}`);
      const streams = await p.list(p.tv);
      assert.deepEqual(tagsOf(streams), [], 'the cached answer, filtered for the TV: nothing');
      assert.deepEqual(asked(), before, 'no search went out');
    });
  }

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop().catch(() => {});
  servers.forEach((s) => { s.closeAllConnections?.(); s.close(); });
}
if (report.status !== 'pass' && world) report.log = world.log().slice(-6000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
