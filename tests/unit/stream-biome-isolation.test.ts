// Screen-cap and Biome isolation across handleStream, biomeOf, recentDeliveries, and walkOns.
// Runs the real Express play route, handleStream, deviceProfiles, and stand-in Yamata Reactor.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/stream-biome-isolation.test.ts
import { after, beforeEach, mock, test } from 'node:test';
import { noneRests } from './local-indexers.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import express from 'express';
import { REPO_ROOT, redirectConfigDir } from './redirect-config.ts';
import { standInReactor, until, type PrepareAnswer } from './stand-in-reactor.ts';
import type { BiomePicks } from '../../src/biome/picks.ts';

const redirected = redirectConfigDir('ck-stream-biome-isolation-');

const LIVING_KEY = 'living-room-key';
const BEDROOM_KEY = 'bedroom-tv-key';

const LIVING_PICKS: BiomePicks = {
  screenSharpness: '4k', screenColor: 'dv',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['4k'], ['1080p'], ['720p']], source: [], service: [],
  color: [['dvHdr'], ['hdr'], ['sdr']], extras: [], maxGbPerHour: null, holdOn: 'sharpness',
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
};

const BEDROOM_PICKS: BiomePicks = {
  screenSharpness: '720p', screenColor: 'sdr',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['720p']], source: [], service: [],
  color: [['sdr']], extras: [], maxGbPerHour: null, holdOn: 'sharpness',
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
};

const BASE_FILTERS = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} } };

fs.writeFileSync(path.join(redirected.tmpDir, 'users.json'), JSON.stringify({
  jwtSecret: 'synthetic-jwt-secret',
  deviceProfiles: true,
  users: [{
    id: 'viewer-1',
    username: 'viewer',
    passwordHash: 'synthetic',
    createdAt: '2026-11-01T00:00:00.000Z',
    manifests: [
      { id: LIVING_KEY, name: 'Living Room', createdAt: '2026-11-01T00:00:00.000Z' },
      {
        id: BEDROOM_KEY,
        name: 'Bedroom',
        createdAt: '2026-11-02T00:00:00.000Z',
        filters: { ...BASE_FILTERS, picks: BEDROOM_PICKS },
      },
    ],
  }],
}));

const { generateToken } = await import('../../src/auth/auth.ts');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { config, configData } = await import('../../src/config/index.ts');
const { saveProfilePicks } = await import('../../src/config/deviceProfiles.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { handleStream, clearProfileStreamState } = await import('../../src/play/streamHandler.ts');
const { endProfileSessions } = await import('../../src/play/playEntry.ts');
/** As the server does when a Biome's answers are saved, its link is renewed, or it is deleted. */
const endProfile = (key: string) => { endProfileSessions(key); clearProfileStreamState(key); };
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { biomeOf } = await import('../../src/play/biomeHunt.ts');
const { makePlayContext } = await import('../../src/play/playContext.ts');
const { clearRegenerationGroups, createRegenerationGroup } = await import('../../src/play/regeneration.ts');
const { decodeTileEnvelope, encodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');
const { linkRefsOf } = await import('../../src/play/streamLinks.ts');

const GB = 1_000_000_000;
const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener): Promise<string> => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const reactorSays = new Map<string, PrepareAnswer>();
let onPrepare: ((title: string) => void) | undefined;
const BUSY: PrepareAnswer = { status: 503, body: { error: 'busy', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'busy' } };
const reactor = await standInReactor(asked => {
  onPrepare?.(asked.release.title);
  return reactorSays.get(asked.release.title) ?? {};
});
setKaijuBackendForTests(createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] }));
const triedSince = (from: number): string[] => reactor.prepares.slice(from).map(p => p.release.title).filter((t, i, all) => t !== all[i - 1]);

const films = new Map<string, { name: string; year: string }>();
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1') return cfg;
  const id = /tt\d+/.exec(url.pathname)?.[0] ?? `tt${/\/3\/movie\/(\d+)$/.exec(url.pathname)?.[1]}`;
  const film = films.get(id);
  const data = !film ? undefined
    : url.host === 'v3-cinemeta.strem.io' ? { meta: { id, imdb_id: id, type: 'movie', name: film.name, year: film.year, releaseInfo: film.year } }
    : url.pathname.startsWith('/3/find/') ? { movie_results: [{ id: Number(id.slice(2)), title: film.name, original_title: film.name, original_language: 'en', release_date: `${film.year}-06-01`, genre_ids: [18] }], tv_results: [] }
    : url.pathname.startsWith('/3/movie/') ? { id: Number(id.slice(2)), title: film.name, release_date: `${film.year}-06-01`, runtime: 120, release_dates: { results: [] }, alternative_titles: { titles: [] } }
    : undefined;
  cfg.adapter = async () => {
    if (!data) throw new AxiosError(`no stand-in for ${cfg.url}`, 'ECONNREFUSED', cfg);
    return { data, status: 200, statusText: 'OK', headers: {}, config: cfg };
  };
  return cfg;
});

interface Offered { title: string; size: number }
async function makeIndexer(name: string, offered: Offered[], options: { onNzb?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean } = {}) {
  const base = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://indexer');
    if (url.pathname.startsWith('/nzb/')) {
      if (options.onNzb?.(req, res)) return;
      const title = decodeURIComponent(url.pathname.slice('/nzb/'.length, -'.nzb'.length));
      res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${name}-${title}@x</segment></segments></file></nzb>`);
      return;
    }
    const items = offered.map(r => `<item><title>${r.title}</title><guid>${name}-${r.title}</guid><link>${base}/nzb/${encodeURIComponent(r.title)}.nzb</link>`
      + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="${r.size * GB}"/></item>`).join('');
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="${offered.length}"/>${items}</channel></rss>`);
  });
  return { base, entry: { name, url: `${base}/api`, apiKey: 'k', enabled: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] } } };
}

const app = express();
app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ handleStream }));
const base = await listen(app);
servers.at(-1)!.maxRequestsPerSocket = 1; // no idle connection, whose timer a held clock cannot clear (hunt-order-and-backups.test.ts)

const saved = { ...configData }, playDefaults = { ...config.play! };
beforeEach(() => {
  clearSearchCache();
  clearRegenerationGroups();
  reactorSays.clear();
  onPrepare = undefined;
  Object.assign(configData, {
    searchConfig: { tmdbApiKey: 'test-tmdb-key' },
    play: { ...playDefaults, whenToResolve: 'on-tile-selection' },
    devDiagnostics: false,
    filters: { ...BASE_FILTERS, picks: LIVING_PICKS },
  });
  saveProfilePicks('viewer-1', LIVING_KEY, LIVING_PICKS);
  saveProfilePicks('viewer-1', BEDROOM_KEY, BEDROOM_PICKS);
});

after(() => {
  axios.interceptors.request.eject(interceptor);
  setKaijuBackendForTests(null);
  reactor.close();
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  Object.assign(configData, saved);
  redirected.restore();
});

type Entry = { url: string; title: string };
const listFor = async (manifestKey: string, filmId: string): Promise<Entry[]> =>
  (await requestContext.run({ baseUrl: base, pathPrefix: '/stremio', manifestKey }, () => streamsFor('movie', filmId))).streams as Entry[];
const envelopeOf = (entry: Entry) => decodeTileEnvelope(new URL(entry.url).searchParams.get('t')!)!;
const entryOf = (entries: Entry[], title: string): Entry => entries.slice(1).find(e => envelopeOf(e).title === title)!;
const press = async (url: string): Promise<URL> => {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 302, `expected 302 redirect, got ${res.status}`);
  return new URL(res.headers.get('location')!);
};
const videoOf = (to: URL): string | undefined => {
  assert.match(to.pathname, /\/play\/v$/, 'expected redirect to /play/v');
  return reactor.prepares.find(p => to.searchParams.get('path')!.includes(p.key.slice(0, 12)))?.release.title;
};
const film = (id: string, name: string) => {
  films.set(id, { name, year: '2024' });
  return (tags: string) => `${name} 2024 ${tags}`.replace(/[ .]+/g, '.');
};

test('restricted Biome route enforces its own screen cap across omitted sk/fbg, cross-profile sk, cross-profile fbg, and cross-profile play-entry', async () => {
  const r = film('tt9200001', 'Night Beacon');
  const uhdDv = r('2160p.WEB-DL.DV.HDR10.H.265-UHD1');
  const idx = await makeIndexer('Main', [{ title: uhdDv, size: 22 }]);
  configData.indexers = [idx.entry] as never;

  const livingEntries = await listFor(LIVING_KEY, 'tt9200001');
  const playEntryEnv = envelopeOf(livingEntries[0]);
  const tileEnv = envelopeOf(entryOf(livingEntries, uhdDv));
  assert.ok(tileEnv.ref, 'tile carries a ref');
  assert.ok(tileEnv.fbg, 'tile carries living-room fbg');
  assert.ok(typeof playEntryEnv.sk === 'string' && playEntryEnv.sk.startsWith(`${LIVING_KEY}:`), 'play-entry carries living-room sk');

  const variants: { name: string; path: string; payload: Record<string, unknown>; expectedStatus: number }[] = [
    { name: 'omitted sk and fbg', path: 'Night.Beacon.mkv', payload: { ref: tileEnv.ref, ty: 'movie' }, expectedStatus: 200 },
    { name: 'cross-profile sk', path: 'Night.Beacon.mkv', payload: { ref: tileEnv.ref, sk: playEntryEnv.sk, ty: 'movie' }, expectedStatus: 200 },
    { name: 'cross-profile fbg', path: 'Night.Beacon.mkv', payload: { ref: tileEnv.ref, fbg: tileEnv.fbg, ty: 'movie' }, expectedStatus: 200 },
    { name: 'cross-profile play-entry', path: 'play-entry', payload: { sk: playEntryEnv.sk, fbg: playEntryEnv.fbg }, expectedStatus: 400 },
  ];

  for (const v of variants) {
    const from = reactor.prepares.length;
    const t = encodeTileEnvelope(v.payload as never);
    const res = await fetch(`${base}/stremio/${BEDROOM_KEY}/play/stream/${v.path}?t=${t}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(res.status, v.expectedStatus, `${v.name}: unexpected HTTP status`);
    if (v.expectedStatus === 200) {
      assert.equal(res.headers.get('content-type'), 'video/mp4', `${v.name}: expected failure video`);
    }
    await res.body?.cancel();
    assert.deepEqual(triedSince(from), [], `${v.name}: restricted Biome must never grab a 4K DV copy`);
  }
});

test('title without imdbId (empty sessionKey) stays bound to its route Biome before and after group expiry', async () => {
  const play = makePlayContext({ manifestKey: BEDROOM_KEY, type: 'movie' });
  assert.equal(play.sessionKey, '');
  assert.equal(biomeOf(play)?.picks.screenSharpness, '720p');
  assert.equal(biomeOf(play)?.picks.screenColor, 'sdr');

  const title = 'No.Imdb.Film.2024.2160p.WEB-DL.DV.HDR10.H.265-NOID';
  const idx = await makeIndexer('Main', [{ title, size: 22 }]);
  const cand = { nzbUrl: `${idx.base}/nzb/${encodeURIComponent(title)}.nzb`, title, indexerName: 'Main', size: 22 * GB };
  const [ref] = linkRefsOf([cand]);
  createRegenerationGroup('no-imdb-group', [cand], play);

  // Live group with empty sessionKey on bedroom-key route must block 4K DV.
  let from = reactor.prepares.length;
  const t = encodeTileEnvelope({ ref, fbg: 'no-imdb-group', ty: 'movie' });
  let res = await fetch(`${base}/stremio/${BEDROOM_KEY}/play/stream/NoImdb.mkv?t=${t}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  await res.body?.cancel();
  assert.deepEqual(triedSince(from), [], 'live empty-sessionKey group must stay bound to Bedroom Biome');

  // After group expires, the same tile on bedroom-key route must still block 4K DV.
  clearRegenerationGroups();
  from = reactor.prepares.length;
  res = await fetch(`${base}/stremio/${BEDROOM_KEY}/play/stream/NoImdb.mkv?t=${t}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  await res.body?.cancel();
  assert.deepEqual(triedSince(from), [], 'expired group must still resolve Bedroom Biome via routeKey');
});

test('recentDeliveries isolates Biomes and re-checks screen cap after lowering picks', async () => {
  const r = film('tt9200002', 'Harbor Drift');
  const uhdDv = r('2160p.WEB-DL.DV.HDR10.H.265-UHD2');
  const hdSdr = r('720p.WEB-DL.H.264-SDR2');
  const idx = await makeIndexer('Main', [{ title: uhdDv, size: 22 }, { title: hdSdr, size: 3 }]);
  configData.indexers = [idx.entry] as never;

  const livingEntries = await listFor(LIVING_KEY, 'tt9200002');
  const bedroomEntries = await listFor(BEDROOM_KEY, 'tt9200002');

  // Living Room clicks 720p SDR while it is BUSY -> Regeneration walks to 4K DV and populates recentDeliveries under the 720p tile.
  reactorSays.set(hdSdr, BUSY);
  assert.equal(videoOf(await press(entryOf(livingEntries, hdSdr).url)), uhdDv);

  // Now 720p SDR becomes healthy. Bedroom clicks its 720p SDR tile within the 10-minute dedup window:
  // it must NEVER receive Living Room's cached 4K DV delivery.
  reactorSays.delete(hdSdr);
  assert.equal(videoOf(await press(entryOf(bedroomEntries, hdSdr).url)), hdSdr, 'Bedroom must not receive Living Room cached 4K DV');

  // Same-profile cap lowering without clearing caches explicitly: Living Room lowers screen cap to 720p/sdr.
  // Clicking the 720p SDR tile on Living Room must re-check inHuntOrder(play, [cached.played]) and NOT serve cached 4K DV.
  saveProfilePicks('viewer-1', LIVING_KEY, BEDROOM_PICKS);
  assert.equal(videoOf(await press(entryOf(livingEntries, hdSdr).url)), hdSdr, 'Lowered Living Room cap must not serve cached 4K DV');
});

test('clearProfileStreamState evicts only the target Biome dedup entries and showings', async () => {
  const r = film('tt9200004', 'Coral Line');
  const uhdDv = r('2160p.WEB-DL.DV.HDR10.H.265-UHD4');
  const hdA = r('720p.WEB-DL.H.264-SDRA');
  const hdB = r('720p.WEB-DL.H.264-SDRB');
  const idx = await makeIndexer('Main', [{ title: uhdDv, size: 22 }, { title: hdA, size: 3 }, { title: hdB, size: 2 }]);
  configData.indexers = [idx.entry] as never;

  const livingEntries = await listFor(LIVING_KEY, 'tt9200004');
  const bedroomEntries = await listFor(BEDROOM_KEY, 'tt9200004');

  // Populate dedup entries for both Biomes via Regeneration walk past BUSY hdB (last in both lists, so it wraps to top).
  reactorSays.set(hdB, BUSY);
  assert.equal(videoOf(await press(entryOf(livingEntries, hdB).url)), uhdDv);
  assert.equal(videoOf(await press(entryOf(bedroomEntries, hdB).url)), hdA);

  // Make hdB healthy; both Biomes still hit their cached Regeneration delivery before eviction.
  reactorSays.delete(hdB);
  assert.equal(videoOf(await press(entryOf(livingEntries, hdB).url)), uhdDv, 'Living Room hits dedup before clear');
  assert.equal(videoOf(await press(entryOf(bedroomEntries, hdB).url)), hdA, 'Bedroom hits dedup before clear');

  // Evict Living Room only: Living Room now resolves healthy hdB, while Bedroom keeps its cached delivery.
  clearProfileStreamState(LIVING_KEY);
  assert.equal(videoOf(await press(entryOf(bedroomEntries, hdB).url)), hdA, 'Bedroom dedup entry survives Living Room clear');
  assert.equal(videoOf(await press(entryOf(livingEntries, hdB).url)), hdB, 'Living Room dedup entry was evicted');

  // The showings too: an indexer's refusal, kept with the showing's limits, survives clearing another Biome, but is
  // cleared with its own.
  const runWalkOn = async (filmId: string, name: string, clearKey: string) => {
    const mk = film(filmId, name);
    const uhd = mk('2160p.WEB-DL.DV.HDR10.H.265-W1');
    const fhd = mk('1080p.WEB-DL.HDR10.H.265-W2');
    const hd = mk('720p.WEB-DL.H.264-W3');
    let alphaRefuses = true;
    let holdBeta = true;
    const heldBetaResponses: http.ServerResponse[] = [];
    const alpha = await makeIndexer('Alpha', [{ title: uhd, size: 22 }, { title: hd, size: 3 }], {
      onNzb: (_req, res) => {
        if (!alphaRefuses) return false;
        res.writeHead(429);
        res.end('rate limited');
        return true;
      },
    });
    const beta = await makeIndexer('Beta', [{ title: fhd, size: 10 }], {
      onNzb: (_req, res) => {
        if (holdBeta) {
          heldBetaResponses.push(res);
          return true;
        }
        res.writeHead(503);
        res.end('beta down');
        return true;
      },
    });
    configData.indexers = [alpha.entry, beta.entry] as never;
    noneRests();

    const entries = await listFor(LIVING_KEY, filmId);
    mock.timers.enable({ apis: ['setTimeout'] });
    let redirectUrl: URL;
    try {
      const pressed = press(entryOf(entries, uhd).url);
      await until(() => heldBetaResponses.length > 0, `${name}: Beta NZB fetch started after Alpha 429`);
      mock.timers.tick(60_000);
      redirectUrl = await pressed;
      assert.match(redirectUrl.pathname, /\/play\/stream\//, `${name}: expected self-redirect`);
    } finally {
      mock.timers.reset();
    }
    // Release Beta's stalled NZB fetch as a failure so the in-flight prepare clears before resume.
    holdBeta = false;
    for (const r of heldBetaResponses) { r.writeHead(503); r.end('beta down'); }
    await new Promise(r => setImmediate(r));
    alphaRefuses = false;
    noneRests();
    endProfile(clearKey);
    return { redirectUrl, hd };
  };

  // Clearing Bedroom leaves Living Room's showing as it is, so Alpha's 720p copy is passed by.
  const kept = await runWalkOn('tt9200005', 'Basalt Ridge', BEDROOM_KEY);
  const keptRes = await fetch(kept.redirectUrl.href, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(keptRes.status, 200, 'the showing survives clearing another Biome');
  assert.equal(keptRes.headers.get('content-type'), 'video/mp4');
  await keptRes.body?.cancel();

  // Clearing Living Room ends its showing, so the hunt has new limits and plays Alpha's 720p copy.
  const cleared = await runWalkOn('tt9200006', 'Granite Cove', LIVING_KEY);
  assert.equal(videoOf(await press(cleared.redirectUrl.href)), cleared.hd, 'the showing is cleared for the target Biome');
});

test('a press resumed after the Biome\'s screen cap dropped plays neither its clicked 4K nor what the hunt was at', async () => {
  const r = film('tt9200003', 'Tidal Signal');
  const uhd = r('2160p.WEB-DL.DV.HDR10.H.265-UHD3');
  const fhd = r('1080p.WEB-DL.HDR10.H.265-FHD3');
  const hdSdr = r('720p.WEB-DL.H.264-SDR3');
  const idx = await makeIndexer('Main', [{ title: uhd, size: 22 }, { title: fhd, size: 10 }, { title: hdSdr, size: 3 }]);
  configData.indexers = [idx.entry] as never;

  const livingEntries = await listFor(LIVING_KEY, 'tt9200003');
  // First source (4K) stalls so first-source switch leaves it warming; 1080p also stalls until keep-alive self-redirects at ci=1.
  reactorSays.set(uhd, 'never').set(fhd, 'never');

  mock.timers.enable({ apis: ['setTimeout'] });
  let redirectUrl: URL;
  try {
    const from = reactor.prepares.length;
    const pressed = press(entryOf(livingEntries, uhd).url);
    await until(() => triedSince(from).includes(uhd), '4K started');
    mock.timers.tick(25_000); // first-source switch moves from 4K to 1080p
    await until(() => triedSince(from).includes(fhd), '1080p started');
    mock.timers.tick(55_000); // keep-alive time up -> self-redirect, both still preparing
    redirectUrl = await pressed;
    assert.match(redirectUrl.pathname, /\/play\/stream\//, 'expected self-redirect');
  } finally {
    mock.timers.reset();
  }

  // Lower Living Room's screen cap to 720p/sdr before the player follows the self-redirect.
  // 720p SDR is busy, so nothing is left to play: were the newly blocked 4K still waited for, it would be played.
  saveProfilePicks('viewer-1', LIVING_KEY, BEDROOM_PICKS);
  endProfile(LIVING_KEY);
  reactorSays.set(fhd, BUSY).set(hdSdr, BUSY);

  const res = await fetch(redirectUrl.href, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 200, 'the failure video, never the newly blocked 4K');
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  await res.body?.cancel();
});

test('a slow clicked 4K is no longer waited for when the Biome\'s screen cap drops mid-request', async () => {
  const r = film('tt9200007', 'Cinder Shoal');
  const uhd = r('2160p.WEB-DL.DV.HDR10.H.265-UHD7');
  const hdSdr = r('720p.WEB-DL.H.264-SDR7');
  const idx = await makeIndexer('Main', [{ title: uhd, size: 22 }, { title: hdSdr, size: 3 }]);
  configData.indexers = [idx.entry] as never;

  const livingEntries = await listFor(LIVING_KEY, 'tt9200007');
  reactorSays.set(uhd, 'never').set(hdSdr, BUSY);
  // Lower Living Room's cap while the second candidate is being checked so the hunt finds nothing
  // while the clicked 4K copy is still preparing.
  onPrepare = (title) => {
    if (title === hdSdr) saveProfilePicks('viewer-1', LIVING_KEY, BEDROOM_PICKS);
  };

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const from = reactor.prepares.length;
    const responsePromise = fetch(entryOf(livingEntries, uhd).url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    await until(() => triedSince(from).includes(uhd), '4K warming started');
    mock.timers.tick(25_000); // the clicked one is slow: the hunt tries hdSdr beside it
    const res = await responsePromise;
    assert.equal(res.status, 200, 'the failure video, not the newly blocked 4K');
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    await res.body?.cancel();
  } finally {
    mock.timers.reset();
    onPrepare = undefined;
  }
});

test('PUT /api/profiles/:key/picks clears recentDeliveries through the real server wiring', async (t) => {
  const uhd = 'Server.Wire.2024.2160p.WEB-DL.DV.HDR10.H.265-SRV1';
  const hd = 'Server.Wire.2024.720p.WEB-DL.H.264-SRV2';
  const idx = await makeIndexer('Main', [{ title: uhd, size: 22 }, { title: hd, size: 3 }]);

  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-server-biome-wiring-'));
  const at = (p: string) => path.join(appDir, p);
  fs.cpSync(path.join(REPO_ROOT, 'src'), at('src'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO_ROOT, f), at(f));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), at('node_modules'));
  fs.mkdirSync(at('config'));
  fs.writeFileSync(at('busy.txt'), hd);

  const standInProgram = `#!${process.execPath}
const fs = require('node:fs'), http = require('node:http');
const catalog = new Map();
http.createServer((req, res) => {
  let text = '';
  req.on('data', d => { text += d; }).on('end', () => {
    const url = new URL(req.url || '/', 'http://localhost');
    const json = (s, b) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
    const body = text ? JSON.parse(text) : undefined;
    if (url.pathname === '/v1/notices') return res.writeHead(200).flushHeaders();
    if (url.pathname === '/v1/config') return json(200, { providers: body.providers.length, connections: 7 });
    if (url.pathname === '/v1/health') return json(200, { configured: true, pool: { plan: 7, open: 0, busy: 0 }, providers: [], playing: false, copies: catalog.size });
    if (url.pathname === '/v1/prepare') {
      const busy = fs.readFileSync(${JSON.stringify(at('busy.txt'))}, 'utf8').trim();
      if (busy && body.release.title === busy) return json(503, { error: 'busy', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'busy' });
      const known = catalog.get(body.key);
      if (known) return json(200, { ...known, libraryHit: true, timings: { parseMs: 0, gateMs: 0, archiveMs: 0, durationMs: 0, totalMs: 0 } });
      const made = { fileId: 'f-' + body.release.title, key: body.key, name: body.release.title + '.mkv', size: 1000, mime: 'video/x-matroska', durationSec: null, archiveKind: 'plain', libraryHit: false, timings: { parseMs: 1, gateMs: 1, archiveMs: 1, durationMs: 1, totalMs: 4 } };
      catalog.set(body.key, made);
      return json(200, made);
    }
    if (url.pathname === '/v1/prepared') {
      const known = catalog.get(url.searchParams.get('key') || '');
      return known ? json(200, { ...known, libraryHit: true }) : json(404, { error: 'not_prepared', reason: 'not_prepared' });
    }
    if (url.pathname.startsWith('/v1/stream/')) {
      const id = decodeURIComponent(url.pathname.slice('/v1/stream/'.length));
      if (![...catalog.values()].some(p => p.fileId === id)) return json(404, { error: 'unknown_file', reason: 'unknown_file' });
      res.writeHead(206, { 'Content-Range': 'bytes 0-0/1000', 'Content-Length': '1' });
      return res.end('x');
    }
    json(404, { error: 'not_found' });
  });
}).listen(process.argv[process.argv.indexOf('-socket') + 1], () => console.log('ready'));
process.stdin.resume().on('end', () => process.exit(0));
`;
  fs.writeFileSync(at('reactor.cjs'), standInProgram, { mode: 0o755 });
  fs.writeFileSync(at('offline.mjs'), `import dns from 'node:dns';
const lookup = dns.lookup;
dns.lookup = (host, ...rest) => (host === 'localhost' ? lookup(host, ...rest) : rest.at(-1)(Object.assign(new Error('offline'), { code: 'ENOTFOUND' })));`);

  fs.writeFileSync(at('config/users.json'), JSON.stringify({
    jwtSecret: 'synthetic-jwt-secret',
    deviceProfiles: true,
    users: [{
      id: 'viewer-1',
      username: 'viewer',
      passwordHash: 'synthetic',
      createdAt: '2026-11-01T00:00:00.000Z',
      manifests: [
        { id: LIVING_KEY, name: 'Living Room', createdAt: '2026-11-01T00:00:00.000Z' },
        { id: BEDROOM_KEY, name: 'Bedroom', createdAt: '2026-11-02T00:00:00.000Z', filters: { ...BASE_FILTERS, picks: BEDROOM_PICKS } },
      ],
    }],
  }));
  fs.writeFileSync(at('config/config.json'), JSON.stringify({
    indexers: [idx.entry],
    play: { whenToResolve: 'on-tile-selection' },
    filters: { ...BASE_FILTERS, picks: LIVING_PICKS },
    healthChecks: { providers: [{ id: 'p', name: 'P', enabled: true, type: 'pool', host: '127.0.0.1', port: 9, useTLS: false, username: 'u', password: 'p', connections: 7 }] },
  }));
  const uhdCand = { nzbUrl: `${idx.base}/nzb/${encodeURIComponent(uhd)}.nzb`, title: uhd, indexerName: 'Main', size: 22 * GB };
  const hdCand = { nzbUrl: `${idx.base}/nzb/${encodeURIComponent(hd)}.nzb`, title: hd, indexerName: 'Main', size: 3 * GB };
  const now = Date.now();
  fs.writeFileSync(at('config/stream-links.jsonl'), [
    JSON.stringify({ ref: 'ref-uhd', at: now, nzbUrl: uhdCand.nzbUrl, title: uhd, indexerName: 'Main' }),
    JSON.stringify({ ref: 'ref-hd', at: now, nzbUrl: hdCand.nzbUrl, title: hd, indexerName: 'Main' }),
  ].join('\n') + '\n');
  fs.writeFileSync(at('config/regeneration-groups.json'), JSON.stringify([{
    version: 3,
    id: 'srv-group',
    candidates: [uhdCand, hdCand],
    context: makePlayContext({ manifestKey: LIVING_KEY, type: 'movie', imdbId: 'tt9200008' }),
    createdAt: now,
  }]));

  const free = net.createServer().listen(0, '127.0.0.1');
  await new Promise(r => free.once('listening', r));
  const { port } = free.address() as AddressInfo;
  await new Promise(r => free.close(r));

  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BACKEND_ID|INDEXER_|HEALTH_CHECK_|ALTMOUNT|KAIJU_|NODE_TEST_CONTEXT|NODE_OPTIONS|BASE_URL)/.test(k)));
  const child = spawn(process.execPath, ['--import', './offline.mjs', '--import', 'tsx', 'src/server.ts'], {
    cwd: appDir,
    signal: t.signal,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...clean, PORT: String(port), ALTMOUNT_BUILT_IN: 'true', KAIJU_REACTOR_BIN: at('reactor.cjs'), KAIJU_DISTRIBUTOR_BIN: at('reactor.cjs'), STANDIN_BUSY: at('busy.txt') },
  });
  let log = '';
  const ended = new Promise<number | null>(r => child.once('exit', r));
  try {
    await new Promise<void>((resolve, reject) => {
      const check = (d: Buffer) => {
        log += d.toString();
        if (log.includes('Codename: Kaiju is running!')) resolve();
      };
      child.stdout.on('data', check);
      child.stderr.on('data', check);
      void ended.then(() => reject(new Error(`server exited early:\n${log.slice(-2000)}`)));
    });

    const srvBase = `http://127.0.0.1:${port}`;
    const tileT = encodeTileEnvelope({ ref: 'ref-hd', fbg: 'srv-group', sk: `${LIVING_KEY}:movie:tt9200008::`, ty: 'movie' });
    const streamUrl = `${srvBase}/stremio/${LIVING_KEY}/play/stream/ServerWire.mkv?t=${tileT}`;
    const playOnce = async () => {
      const res = await fetch(streamUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      assert.equal(res.status, 302, `expected 302 from real server, got ${res.status}\n${log.slice(-1500)}`);
      const loc = new URL(res.headers.get('location')!);
      return loc.searchParams.get('path') ?? '';
    };

    // 1. hd is BUSY -> Regeneration walks to uhd and caches recentDeliveries under the hd click.
    assert.ok((await playOnce()).includes(uhd), 'initial walk resolves to 4K while 720p is busy');

    // 2. hd becomes healthy -> fresh click still serves cached 4K from recentDeliveries.
    fs.writeFileSync(at('busy.txt'), '');
    assert.ok((await playOnce()).includes(uhd), 'second click hits recentDeliveries before picks save');

    // 3. Save the SAME 4K-allowing picks via PUT /api/profiles/:key/picks: inHuntOrder still allows 4K,
    //    so only clearProfileStreamState(key) in src/server.ts can evict the cached 4K delivery.
    const token = generateToken({ id: 'viewer-1', username: 'viewer' } as never);
    const putRes = await fetch(`${srvBase}/api/profiles/${LIVING_KEY}/picks`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ picks: LIVING_PICKS }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(putRes.status, 200, `PUT /api/profiles/:key/picks failed: ${await putRes.text()}`);

    // 4. Next click must now resolve healthy hd instead of the evicted 4K dedup entry.
    assert.ok((await playOnce()).includes(hd), 'PUT /api/profiles/:key/picks must evict recentDeliveries via server wiring');
  } finally {
    child.kill('SIGTERM');
    await ended;
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('Pulse Hunt\'s video is gone: a backup of it that the Biome\'s lowered screen cap leaves out does not play', async () => {
  const r = film('tt9200011', 'Juniper Strait');
  const uhd = r('2160p.WEB-DL.DV.HDR10.H.265-UHD11');
  const fhd = r('1080p.WEB-DL.HDR10.H.265-FHD11');
  const hdSdr = r('720p.WEB-DL.H.264-SDR11');
  const idx = await makeIndexer('Main', [{ title: uhd, size: 22 }, { title: fhd, size: 10 }, { title: hdSdr, size: 3 }]);
  configData.indexers = [idx.entry] as never;
  const before = await listFor(LIVING_KEY, 'tt9200011');
  for (const title of [uhd, fhd]) assert.equal(videoOf(await press(entryOf(before, title).url)), title);
  clearSearchCache();
  const entries = await listFor(LIVING_KEY, 'tt9200011');
  const video = await press(entries[0].url);
  assert.equal(videoOf(video), uhd);
  reactor.forget(video.searchParams.get('path')!);
  saveProfilePicks('viewer-1', LIVING_KEY, BEDROOM_PICKS);
  assert.equal(videoOf(await press(entries[0].url)), hdSdr);
});
