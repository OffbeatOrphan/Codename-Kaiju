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
import { badSource, standInReactor, until, type PrepareAnswer } from './stand-in-reactor.ts';
import type { BiomePicks } from '../../src/biome/picks.ts';

const redirected = redirectConfigDir('ck-biome-callers-');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { config, configData } = await import('../../src/config/index.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');
const { kaijuSearch } = await import('../../src/addon/searchOrchestrator.ts');
const { applyUserFilters } = await import('../../src/addon/resultProcessor.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { handleStream } = await import('../../src/play/streamHandler.ts');
const { endProfileSessions } = await import('../../src/play/playEntry.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { clearRegenerationGroups, getRegenerationGroup } = await import('../../src/play/regeneration.ts');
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

interface Offered { title: string; size: number; pubDate?: string }
/** An indexer that has `offered`. `held`: its search answers wait for `release()`; `heldNzbs`: these releases' NZBs wait for
 *  `releaseNzbs()`. */
async function makeIndexer(name: string, offered: Offered[], { held = false, backup = false, heldNzbs = [] as string[], movieSearchParams = ['q'], byQuery }: { held?: boolean; backup?: boolean; heldNzbs?: string[]; movieSearchParams?: string[]; byQuery?: (url: URL) => Offered[] } = {}) {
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
    const shown = byQuery ? byQuery(url) : offered;
    const items = shown.map(r => `<item><title>${r.title}</title><guid>${name}-${r.title}</guid><link>${base}/nzb/${encodeURIComponent(r.title)}.nzb</link>`
      + `<pubDate>${r.pubDate ?? 'Mon, 01 Jan 2024 00:00:00 +0000'}</pubDate><newznab:attr name="size" value="${r.size * GB}"/></item>`).join('');
    const send = () => {
      res.on('finish', () => { answered++; });
      res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
      res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="${shown.length}"/>${items}</channel></rss>`);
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
    entry: { name, url: `${base}/api`, apiKey: 'k', enabled: true, ...(backup ? { backup: true } : {}), caps: { version: 2, movieSearchParams, tvSearchParams: ['q'] } },
  };
}

const app = express();
app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ handleStream }));
const base = await listen(app);
servers.at(-1)!.maxRequestsPerSocket = 1; // no idle connection, whose timer a held clock cannot clear (hunt-order-and-backups.test.ts)

const PICKS: BiomePicks = {
  screenSharpness: '4k', screenColor: 'dv',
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
  // Three at a time: the next backup may be checked beside the one that plays.
  assert.deepEqual(triedSince(from).slice(0, 3), [a, b, p]);
  // HDR first now: the backups have joined the list, so the hunt has them all in the order of the new answers, and the
  // first run made this one ready.
  answered({ color: [['hdr'], ['dvHdr']] });
  endProfileSessions('a-test'); // as the server does when the answers are saved
  from = reactor.prepares.length;
  assert.equal(videoOf(await press(entryOf(entries, b).url)), q);
  assert.deepEqual(triedSince(from), [b]);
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

test('Poke the Beast searches nothing while the Survey is on, and says so', async () => {
  const indexer = await makeIndexer('Only', []);
  configData.indexers = [indexer.entry] as never;
  configData.survey = true;
  try {
    assert.deepEqual(await tryIt(), {
      title: 'The Super Mario Bros. Movie (2023)', found: 0, ok: false,
      message: 'Survey is on, so Poke the Beast searched and downloaded nothing. Turn Survey off on the page with your indexers, then try again.',
    });
  } finally { configData.survey = false; }
});

test('1080p and 720p all dead with a 4K copy left on a 1080p screen: nothing to play, and no 4K copy is grabbed', async () => {
  answered({ screenSharpness: '1080p', sharpness: [['1080p'], ['720p']], color: [] });
  const r = film('tt9100017', 'Stone Bridge');
  const fhd = r('1080p.WEB-DL.H.264-AAAA'), hd = r('720p.WEB-DL.H.264-BBBB'), uhd = r('2160p.WEB-DL.HDR10.H.265-CCCC');
  const backup = await makeIndexer('Backup', [{ title: r('2160p.WEB-DL.H.265-DDDD'), size: 20 }], { backup: true });
  const main = await makeIndexer('Main', [{ title: fhd, size: 8 }, { title: hd, size: 4 }, { title: uhd, size: 25 }]);
  reactorSays.set(fhd, badSource('missing_articles')).set(hd, badSource('missing_articles'));
  const entries = await search('tt9100017', [main, backup]);
  assert.deepEqual(listed(entries), [fhd, hd], 'the 4K copy is never listed');
  const from = reactor.prepares.length;
  const res = await fetch(entries[0].url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 200, 'serves failure video when every allowed copy is dead');
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  await res.body?.cancel();
  assert.deepEqual(triedSince(from), [fhd, hd], 'no 4K copy was grabbed from main or backup');

  // After dead marks are remembered, the next list says Nothing to play and still asks no 4K copy through.
  clearSearchCache();
  const again = await search('tt9100017', [main, backup]);
  assert.equal(again.length, 1);
  assert.equal((again[0] as { name?: string }).name, 'Nothing to play');
  assert.match(again[0].title, /^2 Sources found, but your answers say never to play any of them\./);
});

test('on a screen without HDR, backup indexers are asked when only HDR/DV copies exist on main, and never supply a blocked copy', async () => {
  answered({ screenSharpness: '1080p', screenColor: 'sdr', sharpness: [['1080p']], color: [['sdr']] });
  const r = film('tt9100018', 'Glass Cove');
  const mainHdr = r('1080p.WEB-DL.HDR10.H.265-AAAA');
  const mainDv = r('1080p.WEB-DL.DV.H.265-BBBB');
  const backupDvHdr = r('1080p.BluRay.REMUX.DV.H.265-CCCC');
  const backupSdr = r('1080p.WEB-DL.H.264-DDDD');
  const backup = await makeIndexer('Backup', [{ title: backupDvHdr, size: 20 }, { title: backupSdr, size: 8 }], { backup: true });
  const entries = await search('tt9100018', [await makeIndexer('Main', [{ title: mainHdr, size: 12 }, { title: mainDv, size: 12 }]), backup]);
  assert.equal(backup.asked > 0, true, 'backup indexer was asked because main had no playable copy');
  assert.deepEqual(listed(entries), [backupSdr], 'only the SDR backup copy is listed');
});

test('the list and Pulse Hunt both put a younger smaller copy ahead of an older bigger copy, even across two indexers with different dates', async () => {
  answered();
  const r = film('tt9100007', 'Cedar Bridge');
  const shared = r('2160p.WEB-DL.HDR10.H.265-SHAR');
  const fresh = r('2160p.WEB-DL.HDR10.H.265-FRSH');
  const dayMs = 24 * 60 * 60 * 1000;
  const recent = new Date(Date.now() - 20 * dayMs).toUTCString();
  const middle = new Date(Date.now() - 500 * dayMs).toUTCString();
  const old = new Date(Date.now() - 1500 * dayMs).toUTCString();

  // `shared` is on First (recent date) and held Second (old date); early list fires with First only, then Second
  // triggers addToRegenerationGroup / mergeLate so `shared` takes the oldest valid date (1500d) and `fresh` (500d) beats it.
  const first = await makeIndexer('First', [{ title: shared, size: 25, pubDate: recent }]);
  const second = await makeIndexer('Second', [{ title: shared, size: 25, pubDate: old }, { title: fresh, size: 12, pubDate: middle }], { held: true });
  const entries = await search('tt9100007', [first, second]);
  assert.deepEqual(listed(entries), [shared], 'early list went out with First only');
  assert.equal(groupOf(entries).candidates.find(c => c.title === shared)?.postedAt, Date.parse(recent));
  second.release();
  await until(() => groupOf(entries).candidates.length === 2, 'the second indexer\'s release joined');
  assert.equal(groupOf(entries).candidates.find(c => c.title === shared)?.postedAt, Date.parse(old), 'mergeLate kept oldest valid postedAt');
  assert.deepEqual(listed(await listOf('tt9100007')), [fresh, shared]);
  assert.equal(videoOf(await press(entries[0].url)), fresh);
});

test('mergeFound keeps the oldest valid pubDate across imdbid and text queries via searchOrchestrator', async () => {
  const r = film('tt9100023', 'Amber Quay');
  const shared = r('2160p.WEB-DL.HDR10.H.265-SHAR');
  const dayMs = 24 * 60 * 60 * 1000;
  const recent = new Date(Date.now() - 20 * dayMs).toUTCString();
  const old = new Date(Date.now() - 1500 * dayMs).toUTCString();
  const both = await makeIndexer('Dual', [], {
    movieSearchParams: ['q', 'imdbid'],
    byQuery: (url) => [{ title: shared, size: 25, pubDate: url.searchParams.has('imdbid') ? recent : old }],
  });
  configData.indexers = [both.entry] as never;
  const answer = await kaijuSearch({
    type: 'movie',
    imdbId: 'tt9100023',
    title: 'Amber Quay',
    year: '2021',
    isAnime: false,
  }, { holdsSure: () => true });
  const whole = answer.late ? await answer.late : answer;
  assert.equal(whole.indexer.length, 1);
  assert.equal(whole.indexer[0].title, shared);
  assert.equal(whole.indexer[0].pubDate, old, 'mergeFound kept the oldest valid pubDate across queries');
  assert.deepEqual(whole.indexer[0].foundBy, ['id:imdb', 'name:main']);
});

test('deduplicateByUrl keeps the oldest valid pubDate when applyUserFilters merges duplicate links', () => {
  const r = film('tt9100024', 'Moss Basin');
  const shared = r('2160p.WEB-DL.HDR10.H.265-SHAR');
  const fresh = r('2160p.WEB-DL.HDR10.H.265-FRSH');
  const dayMs = 24 * 60 * 60 * 1000;
  const recent = new Date(Date.now() - 20 * dayMs).toUTCString();
  const middle = new Date(Date.now() - 500 * dayMs).toUTCString();
  const old = new Date(Date.now() - 1500 * dayMs).toUTCString();
  const dupLink = 'http://127.0.0.1/nzb/shared.nzb';
  const filtered = applyUserFilters([
    { title: shared, size: 25 * GB, link: dupLink, pubDate: recent, indexerName: 'First' },
    { title: shared, size: 25 * GB, link: dupLink, pubDate: old, indexerName: 'Second' },
    { title: fresh, size: 12 * GB, link: 'http://127.0.0.1/nzb/fresh.nzb', pubDate: middle, indexerName: 'Second' },
  ], [], { quiet: true, filters: { sortOrder: [], enabledPriorities: {}, picks: PICKS } as never });
  assert.deepEqual(filtered.map((x: { title: string }) => x.title), [fresh, shared]);
  assert.equal(filtered.find((x: { title: string }) => x.title === shared)?.pubDate, old);
});

test('a stale clicked 4K tile after lowering the screen to 1080p never plays: live group falls through, backup is asked if none allowed, expired group serves failure video', async () => {
  answered({ screenSharpness: '4k', sharpness: [['4k'], ['1080p']], color: [] });
  const r = film('tt9100019', 'Iron Pier');
  const uhd = r('2160p.WEB-DL.HDR10.H.265-AAAA');
  const fhd = r('1080p.WEB-DL.H.264-BBBB');

  // 1. Live group with an allowed copy: stale clicked 4K tile is dropped and 1080p plays.
  const entries = await search('tt9100019', [await makeIndexer('Main', [{ title: uhd, size: 25 }, { title: fhd, size: 8 }])]);
  assert.deepEqual(listed(entries), [uhd, fhd]);
  answered({ screenSharpness: '1080p', sharpness: [['1080p']], color: [] });
  let from = reactor.prepares.length;
  assert.equal(videoOf(await press(entryOf(entries, uhd).url)), fhd);
  assert.deepEqual(triedSince(from), [fhd], 'the blocked 4K tile was never grabbed');

  // 2. Live group with no allowed copy on main and a 1080p copy on backup: asks backup and plays only 1080p.
  clearSearchCache();
  answered({ screenSharpness: '4k', sharpness: [['4k']], color: [] });
  const fogFilm = film('tt9100020', 'Fog Signal');
  const uhdOnly = fogFilm('2160p.WEB-DL.HDR10.H.265-AAAA');
  const bUhd = fogFilm('2160p.WEB-DL.H.265-BBBB');
  const bFhd = fogFilm('1080p.WEB-DL.H.264-CCCC');
  const backup = await makeIndexer('Backup', [{ title: bUhd, size: 25 }, { title: bFhd, size: 8 }], { backup: true });
  const entries2 = await search('tt9100020', [await makeIndexer('Main', [{ title: uhdOnly, size: 25 }]), backup]);
  assert.deepEqual(listed(entries2), [uhdOnly]);
  answered({ screenSharpness: '1080p', sharpness: [['1080p']], color: [] });
  from = reactor.prepares.length;
  assert.equal(videoOf(await press(entryOf(entries2, uhdOnly).url)), bFhd);
  assert.deepEqual(triedSince(from), [bFhd], 'neither blocked 4K copy was grabbed');

  // 3. Live group with nothing allowed anywhere: failure video with zero grabs.
  clearSearchCache();
  answered({ screenSharpness: '4k', sharpness: [['4k']], color: [] });
  const dryDockFilm = film('tt9100021', 'Dry Dock');
  const onlyUhd = dryDockFilm('2160p.WEB-DL.HDR10.H.265-AAAA');
  const entries3 = await search('tt9100021', [await makeIndexer('Main', [{ title: onlyUhd, size: 25 }])]);
  answered({ screenSharpness: '1080p', sharpness: [['1080p']], color: [] });
  from = reactor.prepares.length;
  let res = await fetch(entryOf(entries3, onlyUhd).url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 200, 'serves failure video when stale clicked tile is the only copy');
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  await res.body?.cancel();
  assert.deepEqual(triedSince(from), [], 'no grab when only a blocked tile exists');

  // 4. Expired Regeneration group: stale clicked 4K tile still never plays.
  clearRegenerationGroups();
  from = reactor.prepares.length;
  res = await fetch(entryOf(entries3, onlyUhd).url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 200, 'serves failure video after Regeneration group expired');
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  await res.body?.cancel();
  assert.deepEqual(triedSince(from), [], 'expired group still blocks the stale 4K tile');
});

test('a clicked entry\'s hunt enforces screen caps, upload age, and backup ordering', async () => {
  answered({ screenSharpness: '4k', sharpness: [['4k'], ['1080p']], color: [] });
  const r = film('tt9100022', 'Salt Wharf');
  const dayMs = 24 * 60 * 60 * 1000;
  const recent = new Date(Date.now() - 20 * dayMs).toUTCString();
  const old = new Date(Date.now() - 1500 * dayMs).toUTCString();
  const blockedUhd = r('2160p.WEB-DL.H.265-UHD1');
  const youngSmall = r('1080p.WEB-DL.H.264-YNG1');
  const oldBig = r('1080p.WEB-DL.H.264-OLD1');
  const bUhd = r('2160p.WEB-DL.H.265-BUHD');
  const bOldBig = r('1080p.WEB-DL.H.264-BOLD');
  const bYoungSmall = r('1080p.WEB-DL.H.264-BYNG');
  const backup = await makeIndexer('Backup', [
    { title: bUhd, size: 30, pubDate: recent },
    { title: bOldBig, size: 20, pubDate: old },
    { title: bYoungSmall, size: 5, pubDate: recent },
  ], { backup: true });
  const entries = await search('tt9100022', [await makeIndexer('Main', [
    { title: blockedUhd, size: 30, pubDate: recent },
    { title: oldBig, size: 20, pubDate: old },
    { title: youngSmall, size: 5, pubDate: recent },
  ]), backup]);
  assert.deepEqual(listed(entries), [blockedUhd, youngSmall, oldBig]);

  // Lower screen to 1080p after listing; mark main allowed copies busy so backups are asked.
  answered({ screenSharpness: '1080p', sharpness: [['1080p']], color: [] });
  reactorSays.set(youngSmall, BUSY).set(oldBig, BUSY);

  // Clicking the stale blockedUhd tile drops it and starts at youngSmall (younger beats bigger), then oldBig, then backup bYoungSmall (ahead of bOldBig and skipping bUhd).
  let from = reactor.prepares.length;
  assert.equal(videoOf(await press(entryOf(entries, blockedUhd).url)), bYoungSmall);
  assert.deepEqual(triedSince(from).slice(0, 3), [youngSmall, oldBig, bYoungSmall]);

  // Clicking oldBig, busy still: Pulse Hunt's ready bYoungSmall plays, and nothing else is tried.
  from = reactor.prepares.length;
  assert.equal(videoOf(await press(entryOf(entries, oldBig).url)), bYoungSmall);
  assert.deepEqual(triedSince(from), [oldBig]);
});


// Each spelling of a last resort in its own film: on Never it is in no list and Pulse Hunt never tries it; an entry listed
// while it was allowed does not play it either once the answer is Never.
const SPELLINGS: [kind: keyof BiomePicks['lastResort'], tags: string[]][] = [
  ['cinema', ['1080p.HD-CAM.x264', 'HD.CAM.1080p.x264', '1080p.DCP.x264', 'DCP.1080p.WEBRip.x264']],
  ['aiUpscale', ['1080p.BluRay.AI.x265', '1080p.Upscaling.x265', '1080p.BluRay.UPS.x265', '1080p.upsUHD.x265', '1080p.AI.Remastered.x265', '1080p.AI.Regraded.x265', '1080p.Remastered.AI.x265', '1080p.Regraded.by.AI.x265']],
  ['burnedIn', ['1080p.WEBRip.HARDCODED.x264', '1080p.WEB-DL.Hardcoded.Subs.H.264']],
];
for (const [i, [kind, spellings]] of SPELLINGS.entries()) {
  test(`${kind} on Never: no spelling of it is listed or played, and an old entry of one plays the good release`, async () => {
    const id = `tt91001${i}0`;
    const r = film(id, 'Tin Compass');
    const good = r('1080p.WEB-DL.H.264-GOOD'), bad = spellings.map((tags, n) => r(`${tags}-BAD${n}`));
    const only = await makeIndexer('Only', [...bad.map(title => ({ title, size: 20 })), { title: good, size: 5 }]);
    answered({ lastResort: { ...PICKS.lastResort, [kind]: true } });
    const old = await search(id, [only]);
    assert.deepEqual(listed(old).sort(), [good, ...bad].sort(), 'allowed, they are all there');
    assert.equal(listed(old)[0], good, 'behind the good one');

    answered();
    const from = reactor.prepares.length;
    for (const title of bad) assert.equal(videoOf(await press(entryOf(old, title).url)), good);
    clearSearchCache();
    const now = await listOf(id);
    assert.deepEqual(listed(now), [good]);
    assert.equal(videoOf(await press(now[0].url)), good);
    assert.deepEqual(triedSince(from).filter(t => t !== good), [], 'the Reactor was never asked for one');
  });
}

test('cinema on Never: a DCP that also says Blu-ray, and one by a group called DCP, are listed and play', async () => {
  answered();
  const id = 'tt9100190';
  const r = film(id, 'Tin Compass');
  const disc = r('1080p.DCP.BluRay.x264-DISC'), group = r('1080p.WEB-DL.H.264-DCP');
  const entries = await search(id, [await makeIndexer('Only', [{ title: disc, size: 8 }, { title: group, size: 5 }])]);
  assert.deepEqual(listed(entries).sort(), [disc, group].sort());
  for (const title of [disc, group]) assert.equal(videoOf(await press(entryOf(entries, title).url)), title);
});

test('aiUpscale on Never: a copy whose subtitles or dub AI made is listed and plays', async () => {
  answered({ dubs: true });
  const id = 'tt9100191';
  const r = film(id, 'Tin Compass');
  const titles = [r('1080p.WEB-DL.H.264.AI.English.Subs-SUBS'), r('1080p.WEB-DL.H.264.AI.Hindi.Dubbed-DUB')];
  const entries = await search(id, [await makeIndexer('Only', titles.map((title, n) => ({ title, size: 8 - n })))]);
  assert.deepEqual(listed(entries).sort(), [...titles].sort());
  for (const title of titles) assert.equal(videoOf(await press(entryOf(entries, title).url)), title);
});
