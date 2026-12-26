// A Biome's answers where a viewer meets them: the list that goes out early, a press of Pulse Hunt, a click whose hunt
// goes on over a self-redirect, and Poke the Beast. The app's own search, list, play route and hunt run; the indexers,
// the title services and the Yamata Reactor are stand-ins. The release names are made up.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/biome-callers.test.ts
import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { standInReactor, until, type PrepareAnswer } from './stand-in-reactor.ts';
import type { BiomePicks } from '../../src/biome/picks.ts';

const redirected = redirectConfigDir('ck-biome-callers-');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { config, configData } = await import('../../src/config/index.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { handleStream } = await import('../../src/play/streamHandler.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { getRegenerationGroup } = await import('../../src/play/regeneration.ts');
const { decodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');
const { tryIt } = await import('../../src/setup/tryIt.ts');

const GB = 1_000_000_000;
const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener): Promise<string> => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// The Yamata Reactor: every release is healthy unless `reactorSays` has another answer for its name.
const reactorSays = new Map<string, PrepareAnswer>();
/** The Reactor could not judge it: it is not played, and not marked dead either, so only the hunt keeps it from a second try. */
const BUSY: PrepareAnswer = { status: 503, body: { error: 'busy', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'busy' } };
const reactor = await standInReactor(asked => reactorSays.get(asked.release.title) ?? {});
setKaijuBackendForTests(createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] }));
/** The releases the Reactor was asked to make ready since `from`, in order, each time a new one was tried. */
const triedSince = (from: number): string[] => reactor.prepares.slice(from).map(p => p.release.title).filter((t, i, all) => t !== all[i - 1]);

// The title services: a film each test adds, in English.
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
/** An indexer that has `offered`. `held`: its search answers wait for `release()`; `heldNzbs`: these releases' NZBs wait for
 *  `releaseNzbs()`. */
async function makeIndexer(name: string, offered: Offered[], { held = false, backup = false, heldNzbs = [] as string[] } = {}) {
  const waiting: (() => void)[] = [], waitingNzbs: (() => void)[] = [];
  let holds = held, holdsNzbs = true, asked = 0, answered = 0;
  const base = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://indexer');
    if (url.pathname.startsWith('/nzb/')) {
      const title = decodeURIComponent(url.pathname.slice('/nzb/'.length, -'.nzb'.length));
      const send = () => res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${name}-${title}@x</segment></segments></file></nzb>`);
      if (holdsNzbs && heldNzbs.includes(title)) waitingNzbs.push(send);
      else send();
      return;
    }
    asked++;
    const items = offered.map(r => `<item><title>${r.title}</title><guid>${name}-${r.title}</guid><link>${base}/nzb/${encodeURIComponent(r.title)}.nzb</link>`
      + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="${r.size * GB}"/></item>`).join('');
    const send = () => {
      res.on('finish', () => { answered++; });
      res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
      res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="${offered.length}"/>${items}</channel></rss>`);
    };
    if (holds) waiting.push(send);
    else send();
  });
  return {
    get asked() { return asked; },
    /** Every search it was sent has its answer. */
    done: () => asked > 0 && answered === asked,
    release() { holds = false; waiting.splice(0).forEach(send => send()); },
    releaseNzbs() { holdsNzbs = false; waitingNzbs.splice(0).forEach(send => send()); },
    entry: { name, url: `${base}/api`, apiKey: 'k', enabled: true, ...(backup ? { backup: true } : {}), caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] } },
  };
}

const app = express();
app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ config, handleStream }));
const base = await listen(app);

const PICKS: BiomePicks = {
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['4k']], source: [], service: [],
  color: [['dvHdr'], ['hdr']], extras: [], maxGbPerHour: null, holdOn: 'sharpness',
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
};
const answered = (changed: Partial<BiomePicks> = {}) => {
  configData.filters = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} }, picks: { ...PICKS, ...changed } } as never;
};

const saved = { ...configData }, playDefaults = { ...config.play! };
beforeEach(() => {
  clearSearchCache();
  // No Ambush: a hunt begins only with a press.
  Object.assign(configData, { searchConfig: { tmdbApiKey: 'test-tmdb-key' }, play: { ...playDefaults, whenToResolve: 'on-tile-selection' }, devDiagnostics: false });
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
type Indexer = Awaited<ReturnType<typeof makeIndexer>>;
const search = (film: string, indexers: Indexer[]): Promise<Entry[]> => {
  configData.indexers = indexers.map(i => i.entry) as never;
  return listOf(film);
};
const listOf = async (film: string): Promise<Entry[]> =>
  (await requestContext.run({ baseUrl: base, pathPrefix: '/stremio', manifestKey: 'a-test' }, () => streamsFor('movie', film))).streams as Entry[];
const groupOf = (entries: Entry[]) => getRegenerationGroup(decodeTileEnvelope(new URL(entries[0].url).searchParams.get('t')!)!.fbg as string)!;
/** The list's releases, Pulse Hunt's own entry left out. */
const listed = (entries: Entry[]): string[] => entries.slice(1).map(titleOf);
const titleOf = (entry: Entry): string => decodeTileEnvelope(new URL(entry.url).searchParams.get('t')!)!.title as string;
const entryOf = (entries: Entry[], title: string): Entry => entries.slice(1).find(e => titleOf(e) === title)!;

/** A Player's request: where it is sent next. */
const press = async (url: string): Promise<URL> => {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 302, 'neither a video nor a self-redirect');
  return new URL(res.headers.get('location')!);
};
/** The release whose video a Player was sent to. */
const videoOf = (to: URL): string | undefined => {
  assert.match(to.pathname, /\/play\/v$/, 'sent to a video');
  return reactor.prepares.find(p => to.searchParams.get('path')!.includes(p.key.slice(0, 12)))?.release.title;
};
const film = (id: string, name: string) => {
  films.set(id, { name, year: '2021' });
  return (tags: string) => `${name} 2021 ${tags}`.replace(/[ .]+/g, '.');
};

test('the early list goes by the answers: an indexer with only what never plays does not send it out, the next one\'s good release does', async () => {
  answered();
  const r = film('tt9100001', 'Quiet Harbor');
  const dvHdr = r('2160p.WEB-DL.DV.HDR10.H.265-AAAA'), hdr = r('2160p.WEB-DL.HDR10.H.265-BBBB');
  const cam = r('1080p.CAM.x264-CCCC'), dub = r('FRENCH.2160p.WEB-DL.DV.HDR10.H.265-DDDD');
  const first = await makeIndexer('First', [{ title: cam, size: 3 }, { title: dub, size: 30 }]);
  const second = await makeIndexer('Second', [{ title: hdr, size: 20 }, { title: cam, size: 4 }, { title: dvHdr, size: 12 }], { held: true });
  const third = await makeIndexer('Third', [{ title: r('1080p.WEB-DL.H.264-EEEE'), size: 5 }], { held: true });
  let out: Entry[] | undefined;
  const list = search('tt9100001', [first, second, third]).then(entries => (out = entries));
  await until(() => first.done() && second.asked > 0, 'the first indexer answered');
  for (let i = 0; i < 5; i++) await fetch(`${base}/none`); // the app has read that answer by now
  assert.equal(out, undefined, 'a recording from a cinema and a dub send no list out');
  second.release();
  assert.deepEqual(listed(await list), [dvHdr, hdr], 'in the order of the answers, without what never plays');
  assert.equal(third.done(), false, 'the third indexer was not waited for');
  third.release();
  const entries = out!;
  await until(() => groupOf(entries).candidates.length === 3, 'the third indexer\'s release joined');
});

test('Pulse Hunt gives the answers to the Gemini check: two colors on one level, and the one below plays while the first\'s NZB is stuck', async () => {
  answered({ color: [['dvHdr', 'hdr']] });
  const r = film('tt9100002', 'Amber Crossing');
  const dvHdr = r('2160p.WEB-DL.DV.HDR10.H.265-AAAA'), hdr = r('2160p.WEB-DL.HDR10.H.265-BBBB');
  const entries = await search('tt9100002', [await makeIndexer('Only', [{ title: dvHdr, size: 20 }, { title: hdr, size: 17 }], { heldNzbs: [dvHdr] })]);
  assert.deepEqual(listed(entries), [dvHdr, hdr]);
  // The clock stands still: the 15 s after which any ready release may go first never pass.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    assert.equal(videoOf(await press(entries[0].url)), hdr);
  } finally { mock.timers.reset(); }
});

test('Pulse Hunt waits for the first when the answers put the ready one on a lower level, though its color is the better one', async () => {
  answered({ color: [['hdr'], ['dvHdr']] });
  const r = film('tt9100003', 'Paper Lantern');
  const dvHdr = r('2160p.WEB-DL.DV.HDR10.H.265-AAAA'), hdr = r('2160p.WEB-DL.HDR10.H.265-BBBB');
  const entries = await search('tt9100003', [await makeIndexer('Only', [{ title: dvHdr, size: 20 }, { title: hdr, size: 20 }], { heldNzbs: [hdr] })]);
  assert.deepEqual(listed(entries), [hdr, dvHdr]);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const from = reactor.prepares.length;
    let to: URL | undefined;
    const pressed = press(entries[0].url).then(url => (to = url));
    await until(() => reactor.prepares.length > from, 'the ready one was checked');
    for (let i = 0; i < 5; i++) await fetch(`${base}/none`); // the hunt has read that check by now
    assert.equal(to, undefined, 'it is no Gemini of the first');
    mock.timers.tick(15_000); // the first one's NZB is slow now
    assert.equal(videoOf(await pressed), dvHdr);
  } finally { mock.timers.reset(); }
});

test('Pulse Hunt takes a late release where the answers put it: before the list\'s next one, though that was there first', async () => {
  answered();
  configData.play = { ...playDefaults, whenToResolve: 'on-results' }; // the Ambush, which hunts three releases at a time
  const r = film('tt9100006', 'Winter Ferry');
  const stuck = ['AAAA', 'BBBB', 'CCCC'].map(group => r(`2160p.WEB-DL.DV.HDR10.H.265-${group}`));
  const next = r('2160p.WEB-DL.HDR10.H.265-NEXT'), late = r('2160p.WEB-DL.DV.HDR10.H.265-LATE');
  const fast = await makeIndexer('Fast', [...stuck.map((title, i) => ({ title, size: 30 - 5 * i })), { title: next, size: 18 }], { heldNzbs: stuck });
  const slower = await makeIndexer('Slower', [{ title: late, size: 8 }], { held: true });
  for (const title of stuck) reactorSays.set(title, BUSY);
  const entries = await search('tt9100006', [fast, slower]);
  assert.deepEqual(listed(entries), [...stuck, next]);
  slower.release();
  await until(() => groupOf(entries).candidates.length === 5, 'the late release joined the list');
  fast.releaseNzbs();
  assert.equal(videoOf(await press(entries[0].url)), late);
});

test('a clicked entry\'s hunt over a self-redirect: a late release the answers put before what was tried is next, and nothing is tried twice', async () => {
  answered();
  const r = film('tt9100004', 'Copper Meadow');
  const a = r('2160p.WEB-DL.DV.HDR10.H.265-AAAA'), late = r('2160p.WEB-DL.DV.HDR10.H.265-LATE');
  const b = r('2160p.WEB-DL.HDR10.H.265-BBBB'), c = r('2160p.WEB-DL.HDR10.H.265-CCCC');
  const slower = await makeIndexer('Slower', [{ title: late, size: 15 }, { title: r('2160p.CAM.x265-DDDD'), size: 25 }], { held: true });
  const entries = await search('tt9100004', [await makeIndexer('Fast', [{ title: a, size: 20 }, { title: b, size: 12 }, { title: c, size: 8 }]), slower]);
  assert.deepEqual(listed(entries), [a, b, c]);
  for (const [title, answer] of [[a, BUSY], [b, BUSY], [c, 'never']] as const) reactorSays.set(title, answer);
  const from = reactor.prepares.length;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pressed = press(entryOf(entries, a).url);
    await until(() => triedSince(from).includes(c), 'the hunt came to the third');
    mock.timers.tick(55_000); // the time a first request may take
    const again = await pressed;
    assert.match(again.pathname, /\/play\/stream\//, 'a self-redirect');
    slower.release();
    await until(() => groupOf(entries).candidates.length === 4, 'the late release joined the list');
    assert.equal(videoOf(await press(again.href)), late);
  } finally { mock.timers.reset(); }
  assert.deepEqual(triedSince(from), [a, b, c, late]);
});

test('a clicked entry\'s hunt with backups: they come after the list\'s own, each part in the order of the answers as they are now', async () => {
  answered();
  const r = film('tt9100005', 'Silver Orchard');
  const a = r('2160p.WEB-DL.DV.HDR10.H.265-AAAA'), b = r('2160p.WEB-DL.HDR10.H.265-BBBB');
  const p = r('2160p.WEB-DL.DV.HDR10.H.265-PPPP'), q = r('2160p.WEB-DL.HDR10.H.265-QQQQ');
  const backup = await makeIndexer('Backup', [{ title: r('2160p.CAM.x265-DDDD'), size: 25 }, { title: q, size: 10 }, { title: p, size: 10 }], { backup: true });
  const entries = await search('tt9100005', [await makeIndexer('Main', [{ title: a, size: 20 }, { title: b, size: 12 }]), backup]);
  assert.deepEqual(listed(entries), [a, b]);
  assert.equal(backup.asked, 0);
  reactorSays.set(a, BUSY).set(b, BUSY);
  let from = reactor.prepares.length;
  assert.equal(videoOf(await press(entryOf(entries, a).url)), p);
  assert.deepEqual(triedSince(from), [a, b, p]);
  // HDR first now: the list's own turn round, and so do the backups, still behind them.
  answered({ color: [['hdr'], ['dvHdr']] });
  from = reactor.prepares.length;
  assert.equal(videoOf(await press(entryOf(entries, b).url)), q);
  assert.deepEqual(triedSince(from), [b, a, q]);
});

test('Poke the Beast says how many Sources the answers never play, and plays one once they allow it', async () => {
  answered();
  const r = film('tt6718170', 'The Super Mario Bros. Movie');
  const cam = r('1080p.CAM.x264-AAAA'), dub = r('FRENCH.1080p.WEB-DL.H.264-BBBB');
  const asks = async (offered: Offered[]) => { configData.indexers = [(await makeIndexer('Only', offered)).entry] as never; return tryIt(); };
  const from = reactor.prepares.length;
  assert.deepEqual(await asks([{ title: cam, size: 3 }]), {
    title: 'The Super Mario Bros. Movie (2021)', found: 0, ok: false,
    message: 'Your indexers have 1 Source of The Super Mario Bros. Movie (2021), but your answers in Set up your Biome say never to play it. Change them, then try again.',
  });
  assert.equal((await asks([{ title: cam, size: 3 }, { title: dub, size: 8 }])).message,
    'Your indexers have 2 Sources of The Super Mario Bros. Movie (2021), but your answers in Set up your Biome say never to play any of them. Change them, then try again.');
  assert.match((await asks([])).message, /^Your indexers found no Sources of /, 'nothing found is not the answers\' doing');
  assert.equal(reactor.prepares.length, from, 'nothing was tried');
  answered({ lastResort: { ...PICKS.lastResort, cinema: true } });
  assert.equal((await asks([{ title: cam, size: 3 }])).played?.title, cam);
});
