// A Biome's answers through the whole app: the real server (ui-world/world.mjs) with its fakes on loopback, one Newznab
// indexer and a fake Cinemeta naming the film. A Player is a plain HTTP client asking the list through a Biome's link and
// pressing its entries. The order's own cases are unit tests (biome-order, biome-lists).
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
  id: 'INT-BIOME-ORDER-001',
  boundaries: [...UI_WORLD_BOUNDARIES.slice(0, 2), 'A fake Newznab indexer and a fake Cinemeta naming the film', 'A Player: plain HTTP requests to a Biome\'s install link'],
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

const FILM = 'tt6718170', GB = 1024 ** 3, NAME = 'The.Super.Mario.Bros.Movie.2023';
const release = (tag, tags, size) => ({ tag, title: `${NAME}.${tags}-${tag.toUpperCase()}`, size: size * GB });
const DV_HDR = release('bodvhdr', '2160p.WEB-DL.DV.HDR10.H.265', 20), HDR = release('bohdr', '2160p.WEB-DL.HDR10.H.265', 12);
const DV = release('bodv', '2160p.WEB-DL.DV.H.265', 25), FHD = release('bofhd', '1080p.WEB-DL.H.264', 8), CAM = release('bocam', '1080p.CAM.x264', 3);
const ALL = [CAM, DV, FHD, HDR, DV_HDR];
const NEVER = { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false };
const PICKS = { screenSharpness: '4k', screenColor: 'dv', languages: [['en']], foreign: 'original', dubs: false, sharpness: [['4k']], source: [], service: [], color: [['dvHdr'], ['hdr']],
  extras: [], maxGbPerHour: null, lastResort: NEVER, holdOn: 'sharpness' };
/** The TV's three old settings: 4K hidden. */
const TV = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '4k': false } } };
const media = (tag) => Buffer.from(`synthetic biome bytes ${tag}`);
const tagsOf = (streams) => streams.slice(1).map((s) => {
  const { title } = JSON.parse(Buffer.from(new URL(s.url).searchParams.get('t'), 'base64url').toString());
  return ALL.find((x) => x.title === title)?.tag;
});

const indexer = await createReleaseIndexer(listen);
const cinemeta = await createFakeCinemeta(listen, JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/movie-tt7286456.json`, 'utf8')));
cinemeta.add(FILM, { name: 'The Super Mario Bros. Movie', year: '2023' });
let world;
try {
  world = await createUiWorld({
    root,
    config: { indexers: [{ name: 'Main indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true, caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }], filters: TV },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
  });
  world.backend.useNews(world.news);
  const links = Object.fromEntries(ALL.map((r) => [r.tag, world.backend.addMovie(r.tag, r.title, media(r.tag))]));
  /** `gone`: those whose articles are missing, so their check fails. */
  const offer = (list, gone = []) => indexer.offer(list.map((r) => ({ ...r, link: gone.includes(r) ? world.backend.addMovie(`${r.tag}x`, r.title, media(r.tag), { dead: true }) : links[r.tag] })));
  const user = await world.setupUser();
  const api = async (path, method, body) => {
    const r = await fetch(world.base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const list = async (key) => {
    const r = await fetch(`${world.base}/stremio/${key}/stream/movie/${FILM}.json`);
    assert.equal(r.status, 200);
    return (await r.json()).streams;
  };
  const plays = async (stream, wanted, what) => {
    const r = await fetch(stream.url);
    assert.equal(r.status, 200, what);
    assertBytes(Buffer.from(await r.arrayBuffer()), media(wanted.tag), what);
  };
  const clearSearches = async () => assert.equal((await api('/api/status/clear-cache', 'POST')).status, 200, 'the saved searches are forgotten');
  const old = user.manifestKey;
  const added = async (name, picks) => {
    const { key } = (await api('/api/profiles', 'POST', { name })).json;
    if (picks) assert.equal((await api(`/api/profiles/${key}/picks`, 'PUT', { picks })).status, 200);
    return key;
  };

  offer(ALL);
  const configFile = root + '/config/config.json';
  const filtersOnDisk = () => JSON.parse(fs.readFileSync(configFile, 'utf8')).filters;
  await step('a Biome without answers has today\'s list by its three old settings, a hidden resolution included, and they stay as they were on disk', async () => {
    const before = filtersOnDisk();
    assert.deepEqual(tagsOf(await list(old)), ['bofhd', 'bocam']);
    assert.deepEqual(filtersOnDisk(), before);
    assert.deepEqual(before, TV);
  });

  let hdrFirst, fhdFirst;
  await step('two Biomes\' links with different answers give the same search in two orders, without what never plays', async () => {
    hdrFirst = await added('Living room', PICKS);
    fhdFirst = await added('Bedroom', { ...PICKS, sharpness: [['1080p']], color: [['sdr']], lastResort: { ...NEVER, cinema: true } });
    const searches = indexer.searches.length;
    assert.deepEqual(tagsOf(await list(hdrFirst)), ['bodvhdr', 'bohdr', 'bofhd', 'bodv']);
    assert.deepEqual(tagsOf(await list(fhdFirst)), ['bofhd', 'bohdr', 'bodvhdr', 'bocam', 'bodv'], 'the last resort switched on goes before Dolby Vision without HDR, whose colors come out wrong');
    assert.equal(indexer.searches.length, searches, 'one search served all three');
  });

  await step('everything found is something the person never wants: the list says so in words, and its entry answers with a video', async () => {
    const cinemaOnly = await added('Cabin', PICKS);
    offer([CAM]);
    await clearSearches();
    const streams = await list(cinemaOnly);
    assert.equal(streams.length, 1);
    assert.match(streams[0].title, /^1 Source found, but your answers for Cabin say never to play it\./);
    assert.equal(streams[0].behaviorHints.bingeGroup, undefined);
    const r = await fetch(streams[0].url);
    assert.equal(r.headers.get('content-type'), 'video/mp4');
    await r.body.cancel();
  });

  await step('the first copy is dead: a click on it and Pulse Hunt both play the other HDR copy, not Dolby Vision without HDR', async () => {
    offer([DV, FHD, HDR, DV_HDR], [DV_HDR]);
    await clearSearches();
    const streams = await list(hdrFirst);
    assert.deepEqual(tagsOf(streams), ['bodvhdr', 'bohdr', 'bofhd', 'bodv']);
    await plays(streams[1], HDR, 'the clicked first entry');
    await plays(streams[0], HDR, 'Pulse Hunt');
  });

  await step('answers saved while a list is open count for its next press of Pulse Hunt', async () => {
    const streams = await list(hdrFirst);
    assert.equal((await api(`/api/profiles/${hdrFirst}/picks`, 'PUT', { picks: { ...PICKS, sharpness: [['1080p']], color: [['sdr']] } })).status, 200);
    await plays(streams[0], FHD, 'Pulse Hunt by the new answers');
  });

  await step('1080p and 720p all dead with 4K left on a 1080p screen: nothing to play, and no 4K copy is played', async () => {
    const hd = release('bohd', '720p.WEB-DL.H.264', 4);
    links[hd.tag] = world.backend.addMovie(hd.tag, hd.title, media(hd.tag));
    const tv1080 = await added('Old TV', { ...PICKS, screenSharpness: '1080p', sharpness: [['1080p'], ['720p']], color: [] });
    offer([FHD, hd, HDR], [FHD, hd]);
    await clearSearches();
    const first = await list(tv1080);
    assert.equal(first.length, 3, 'Pulse Hunt plus 1080p and 720p only; 4K is excluded');
    const huntRes = await fetch(first[0].url);
    assert.equal(huntRes.status, 200);
    assert.equal(huntRes.headers.get('content-type'), 'video/mp4', 'failure video, never the live 4K copy');
    await huntRes.body.cancel();
    // Keep dead marks in Source memory: the cached list re-runs the Biome filter with them.
    const afterDead = await list(tv1080);
    assert.equal(afterDead.length, 1);
    assert.equal(afterDead[0].name, 'Nothing to play');
    assert.match(afterDead[0].title, /^1 Source found, but your answers for Old TV say never to play it\./);
  });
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
