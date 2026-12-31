// Which Source a hunt tries next, and when it asks the backup indexers: a list from the shared cache, a Release whose
// indexer refused or took its link down until another indexer brings a copy, the unsure odd names after every other
// maybe, and a dropped line, which crosses no indexer off. The app's own search, list, play route and hunt run; the indexers, the title services and the Yamata Reactor
// are stand-ins. The release names are made up.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/hunt-order-and-backups.test.ts
import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';
import { noneRests } from './local-indexers.ts';
import { badSource, standInReactor, until, type PrepareAnswer } from './stand-in-reactor.ts';

const redirected = redirectConfigDir('ck-hunt-order-');
const LAPTOP = 'laptop-key', TV = 'tv-key';
fs.writeFileSync(path.join(redirected.tmpDir, 'users.json'), JSON.stringify({
  jwtSecret: 'synthetic-jwt-secret', deviceProfiles: true,
  users: [{
    id: 'viewer-1', username: 'viewer', passwordHash: 'synthetic', createdAt: '2026-11-01T00:00:00.000Z',
    manifests: [{ id: LAPTOP, name: 'Laptop', createdAt: '2026-11-01T00:00:00.000Z' }, { id: TV, name: 'TV', createdAt: '2026-11-02T00:00:00.000Z' }],
  }],
}));

const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { config, configData } = await import('../../src/config/index.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { handleStream } = await import('../../src/play/streamHandler.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { clearRegenerationGroups, getRegenerationGroup } = await import('../../src/play/regeneration.ts');
const { forgetDeadSources } = await import('../../src/play/sourceMemory.ts');
const { cacheNzbContent, clearNzbCache } = await import('../../src/health/nzbContentCache.ts');
const { decodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');
const { grabTimes } = await import('../../src/backends/nzbGrab.ts');
const { getSessionPromise } = await import('../../src/play/playEntry.ts');
const { getOrCreateStream } = await import('../../src/play/streamCache.ts');
const { recall } = await import('../../src/play/sourceMemory.ts');
const { makePlayContext } = await import('../../src/play/playContext.ts');
const { holdTimes } = await import('../../src/play/heldRequest.ts');
const { lineTimes } = await import('../../src/indexers/lineDown.ts');
const GB = 1_000_000_000;
const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener): Promise<string> => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// The Yamata Reactor: every release is healthy unless `reactorSays` has another answer for its name, or for one
// indexer's copy of it (`Main: <name>`).
const reactorSays = new Map<string, PrepareAnswer | Promise<PrepareAnswer>>();
const DEAD = badSource('missing_articles');
/** The Reactor could not judge it: not played, and not marked dead either. */
const BUSY: PrepareAnswer = { status: 503, body: { error: 'busy', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'busy' } };
const reactor = await standInReactor(asked => reactorSays.get(`${asked.release.indexer}: ${asked.release.title}`) ?? reactorSays.get(asked.release.title) ?? {});
setKaijuBackendForTests(createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] }));

// The title services know the films a test adds; they place no odd name (their searches do not answer).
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

interface Offered { title: string; size: number; /** Found by this search only: an odd name by the title's ID, a maybe by its name (an ID find the loose rule fits is sure). */ by?: 'id' | 'name' }
interface IndexerSays { backup?: boolean; backupLevel?: number; /** Its search answers wait for `release()`. */ held?: boolean; /** How it answers the grab of an NZB, when not with the NZB. */ grab?: (title: string) => number | undefined; /** These releases' NZBs wait for `releaseNzbs()`. */ heldNzbs?: string[]; /** The first grab gets no answer at all, or one that stops halfway. */ firstGrab?: 'silent' | 'stops'; /** Its feed names this address for every NZB, in place of its own. */ linksTo?: string; /** Its number of downloads for an Ambush (0: no limit); absent: the app's 3. */ ambushGrabs?: number }
/** An indexer that has `offered`. `grabbed`: the releases whose NZB it was asked for, in order. */
async function makeIndexer(name: string, offered: Offered[], { backup = false, backupLevel, held = false, grab = () => undefined, heldNzbs = [], firstGrab, linksTo, ambushGrabs }: IndexerSays = {}) {
  const grabbed: string[] = [], waiting: (() => void)[] = [], waitingNzbs: (() => void)[] = [];
  let asked = 0, holds = held, holdsNzbs = true;
  const base = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://indexer');
    if (url.pathname.startsWith('/nzb/')) {
      const title = decodeURIComponent(url.pathname.slice('/nzb/'.length, -'.nzb'.length));
      grabbed.push(title);
      if (firstGrab && grabbed.length === 1) { if (firstGrab === 'stops') res.writeHead(200).write('<?xml version="1.0"?><nzb'); return; }
      const status = grab(title);
      const send = () => status ? res.writeHead(status).end() : res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${name}-${title}@x</segment></segments></file></nzb>`);
      if (holdsNzbs && heldNzbs.includes(title)) waitingNzbs.push(send); else send();
      return;
    }
    asked++;
    const shown = offered.filter(r => !r.by || (r.by === 'id') === url.searchParams.has('imdbid'));
    const items = shown.map(r => `<item><title>${r.title}</title><guid>${name}-${r.title}</guid><link>${linksTo ?? base}/nzb/${encodeURIComponent(r.title)}.nzb</link>`
      + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="${r.size * GB}"/></item>`).join('');
    const send = () => {
      res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
      res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="${shown.length}"/>${items}</channel></rss>`);
    };
    if (holds) waiting.push(send); else send();
  });
  const server = servers.at(-1)!, { port } = server.address() as AddressInfo;
  return {
    name, grabbed, get asked() { return asked; },
    /** No connection to it is made any more, as when the line is down; `up()`: it is there again. */
    down: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }),
    up: () => new Promise<void>(done => server.listen(port, '127.0.0.1', done)),
    release() { holds = false; waiting.splice(0).forEach(send => send()); },
    releaseNzbs() { holdsNzbs = false; waitingNzbs.splice(0).forEach(send => send()); },
    entry: { name, url: `${base}/api`, apiKey: 'k', enabled: true, ...(backup ? { backup: true, ...(backupLevel ? { backupLevel } : {}) } : {}), ...(ambushGrabs !== undefined ? { rateLimits: { ambushGrabs } } : {}), caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } },
  };
}

const app = express();
/** Play requests that came in: a request joins a prepare under way in the same turn it comes in. */
let playsAsked = 0;
/** Play requests not over yet: a clicked entry's hunt ends with its last one. */
let playsOpen = 0;
app.use('/stremio/:manifestKey/play', (_req, res, next) => { playsAsked++; playsOpen++; res.once('close', () => { playsOpen--; }); next(); });
app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ handleStream }));
const base = await listen(app);
// One request a connection: fetch puts a real timer on an idle one, which a test that holds the clock cannot clear, and
// it would end a later request with "Headers Timeout Error".
servers.at(-1)!.maxRequestsPerSocket = 1;

const saved = { ...configData }, playDefaults = { ...config.play! }, usualGrab = { ...grabTimes }, usualLine = { ...lineTimes }, usualHold = { ...holdTimes };
/** Sources hunted at once; no Ambush unless `ambush`: a hunt begins with a press. */
const hunting = (candidateCount: number, ambush = false) => {
  process.env.PLAY_CANDIDATE_COUNT = String(candidateCount); // a tuning number: it works with the dev switch on
  configData.play = { ...playDefaults, whenToResolve: ambush ? 'on-results' : 'on-tile-selection' };
};
beforeEach(() => {
  noneRests();
  clearSearchCache();
  clearRegenerationGroups();
  forgetDeadSources();
  reactorSays.clear();
  Object.assign(grabTimes, usualGrab);
  Object.assign(lineTimes, usualLine, { nextLookMs: 20 });
  Object.assign(holdTimes, usualHold, { firstTryMs: 5, nextTryMs: 10 });
  Object.assign(configData, { searchConfig: { tmdbApiKey: 'test-tmdb-key' }, devDiagnostics: true, filters: { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} } } });
  hunting(1);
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
const listOf = async (film: string, profile = LAPTOP): Promise<Entry[]> =>
  (await requestContext.run({ baseUrl: base, pathPrefix: '/stremio', manifestKey: profile }, () => streamsFor('movie', film))).streams as Entry[];
const search = (film: string, indexers: Indexer[], profile = LAPTOP): Promise<Entry[]> => {
  configData.indexers = indexers.map(i => i.entry) as never;
  return listOf(film, profile);
};
const envelope = (entry: Entry) => decodeTileEnvelope(new URL(entry.url).searchParams.get('t')!)!;
const titleOf = (entry: Entry): string => envelope(entry).title as string;
const listed = (entries: Entry[]): string[] => entries.slice(1).map(titleOf);
const entryOf = (entries: Entry[], title: string): Entry => entries.slice(1).find(e => titleOf(e) === title)!;
const groupOf = (entries: Entry[]) => getRegenerationGroup(envelope(entries[0]).fbg as string)!;

/** The video's own address a Player ends on, its self-redirects followed; undefined: the failure video. */
const videoOf = async (url: string): Promise<URL | undefined> => {
  for (let hop = 0; hop < 10; hop++) {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    await res.body?.cancel();
    if (res.status !== 302) return undefined;
    const to = new URL(res.headers.get('location')!);
    if (/\/play\/v$/.test(to.pathname)) return to;
    url = to.href;
  }
  throw new Error('still redirected');
};
const releaseAt = (video: URL | undefined): string | undefined => video && reactor.prepares.find(p => video.searchParams.get('path')!.includes(p.key.slice(0, 12)))?.release.title;
/** The release a Player ends on; undefined: the failure video. */
const plays = async (url: string): Promise<string | undefined> => releaseAt(await videoOf(url));
/** The releases the Reactor was asked to make ready since `from`, in order, each time a new one was tried. */
const triedSince = (from: number): string[] => reactor.prepares.slice(from).map(p => p.release.title).filter((t, i, all) => t !== all[i - 1]);
let nextFilm = 9200001;
/** A new film: its id, and its releases' names. `r` is sure; `maybe`'s name is cut short, `odd` has another film's. */
const film = (name: string) => {
  const id = `tt${nextFilm++}`;
  films.set(id, { name, year: '2021' });
  const dotted = (s: string) => s.replace(/[ .]+/g, '.');
  return {
    id,
    r: (group: string) => dotted(`${name} 2021 2160p.WEB-DL.H.265-${group}`),
    maybe: (group: string) => dotted(`${name.slice(0, -2)} 2021 2160p.WEB-DL.H.265-${group}`),
    odd: (group: string) => dotted(`Zebra Umbrella Parade 2021 2160p.WEB-DL.H.265-${group}`),
  };
};
/** An indexer at its download limit: it answers searches, and refuses every grab. */
const REFUSES = () => 429;
const offer = (titles: string[]): Offered[] => titles.map((title, i) => ({ title, size: 30 * 0.7 ** i }));

test('a list from the shared cache offers the backups to its hunt: a second Device profile whose sure Sources all fail plays the backup\'s', async () => {
  const { id, r } = film('Quiet Harbor');
  const bad = r('AAAA'), good = r('BBBB');
  reactorSays.set(bad, DEAD);
  const main = await makeIndexer('Main', [{ title: bad, size: 20 }]);
  const backup = await makeIndexer('Backup', [{ title: good, size: 12 }], { backup: true });
  await search(id, [main, backup]);
  const entries = await listOf(id, TV);
  assert.deepEqual(listed(entries), [bad]);
  assert.equal(backup.asked, 0, 'the TV\'s list came from the cache, its sure Source kept, and asked no backup');
  assert.equal(await plays(entries[0].url), good, 'Pulse Hunt on the TV');
  const asks = backup.asked;
  assert.ok(asks > 0);
  // The laptop's hunt has the same offer: the answer is shared, the backup is not asked again.
  forgetDeadSources();
  assert.equal(await plays((await listOf(id))[0].url), good);
  assert.equal(backup.asked, asks);
});

test('a hunt whose every sure Source failed asks a backup that does not answer: another Device profile asks it again', async () => {
  const { id, r } = film('Silver Causeway');
  const bad = r('AAAA'), good = r('BBBB');
  reactorSays.set(bad, DEAD);
  const main = await makeIndexer('Main', [{ title: bad, size: 20 }]);
  const backup = await makeIndexer('Backup', [{ title: good, size: 12 }], { backup: true });
  const entries = await search(id, [main, backup]);
  await backup.down();
  assert.equal(await plays(entries[0].url), undefined, 'the failure video');
  const asked = main.asked;
  await backup.up();
  forgetDeadSources();
  assert.equal(await plays((await listOf(id, TV))[0].url), good);
  assert.equal(main.asked, asked, 'the list came from the cache');
});

test('a hunt whose every sure Source failed goes on through the Backups in their order, and stops at the first that plays', async () => {
  const { id, r, maybe } = film('Lantern Quay');
  const bad = r('AAAA'), unsure = maybe('MMMM'), badToo = r('BBBB'), good = r('CCCC');
  reactorSays.set(bad, DEAD).set(badToo, DEAD);
  const main = await makeIndexer('Main', [{ title: bad, size: 20 }, { title: unsure, size: 15, by: 'name' }]);
  const one = await makeIndexer('One', [{ title: badToo, size: 12 }], { backup: true });
  const two = await makeIndexer('Two', [{ title: good, size: 8 }], { backup: true, backupLevel: 2 });
  const three = await makeIndexer('Three', [{ title: r('DDDD'), size: 6 }], { backup: true, backupLevel: 3 });
  const entries = await search(id, [main, three, two, one]);
  assert.equal(one.asked, 0);
  const from = reactor.prepares.length;
  assert.equal(await plays(entries[0].url), good);
  assert.deepEqual(triedSince(from).filter(t => t !== unsure), [bad, badToo, good]);
  assert.equal(three.asked, 0);
});

test('a list that needed Backup 1, whose sure Source then fails: the hunt asks Backup 2', async () => {
  const { id, r, maybe } = film('Harvest Pier');
  const bad = r('AAAA'), good = r('BBBB');
  reactorSays.set(bad, DEAD);
  const one = await makeIndexer('One', [{ title: bad, size: 12 }], { backup: true });
  const two = await makeIndexer('Two', [{ title: good, size: 8 }], { backup: true, backupLevel: 2 });
  const main = await makeIndexer('Main', [{ title: maybe('MMMM'), size: 15, by: 'name' }]);
  await search(id, [main, one, two]);
  await until(() => one.asked === main.asked, 'Backup 1 is asked every way'); // the list goes out at its first sure Source
  assert.equal(two.asked, 0);
  const asks = one.asked;
  assert.equal(await plays((await listOf(id, TV))[0].url), good, 'another Biome, from the cache');
  assert.equal(one.asked, asks, 'only the one that is left was asked');
});

test('a hunt whose Backup 1 has nothing new asks Backup 2, and with none left plays the maybe', async () => {
  const { id, r, maybe } = film('Orchard Tunnel');
  const bad = r('AAAA'), unsure = maybe('MMMM');
  reactorSays.set(bad, DEAD);
  const one = await makeIndexer('One', [{ title: bad, size: 20 }], { backup: true }), two = await makeIndexer('Two', [], { backup: true, backupLevel: 2 });
  const entries = await search(id, [await makeIndexer('Main', [{ title: bad, size: 20 }, { title: unsure, size: 15, by: 'name' }]), one, two]);
  assert.equal(await plays(entries[0].url), unsure);
  assert.ok(one.asked > 0 && two.asked > 0);
});

test('a clicked entry of a list from the shared cache asks the backups too', async () => {
  const { id, r } = film('Amber Crossing');
  const bad = r('AAAA'), good = r('BBBB');
  reactorSays.set(bad, DEAD);
  const backup = await makeIndexer('Backup', [{ title: good, size: 12 }], { backup: true });
  await search(id, [await makeIndexer('Main', [{ title: bad, size: 20 }]), backup]);
  const entries = await listOf(id, TV);
  assert.equal(await plays(entryOf(entries, bad).url), good);
});

test('after a blocked maybe, its re-upload is tried before an unsure odd name', async () => {
  const { id, maybe, odd } = film('Paper Lantern');
  const bad = maybe('AAAA'), again = `${bad}.mkv`, stranger = odd('BBBB');
  reactorSays.set(bad, DEAD);
  const entries = await search(id, [await makeIndexer('Main', [{ title: bad, size: 20, by: 'name' }, { title: again, size: 15, by: 'name' }, { title: stranger, size: 10, by: 'id' }])]);
  assert.deepEqual(groupOf(entries).candidates.map(c => [c.title, c.flow, c.nameCheck]), [[bad, 'maybe', undefined], [again, 'maybe', undefined], [stranger, 'maybe', 'unsure']]);
  const from = reactor.prepares.length;
  assert.equal(await plays(entries[0].url), again);
  assert.deepEqual(triedSince(from), [bad, again]);
});

// The unsure odd name is the bigger one, so by its size and tags it would be the maybe's Gemini.
for (const [atOnce, how] of [[3, 'hunted beside the sure Source'], [1, 'reached and healthy before the maybe came']] as const) {
  test(`a slower indexer's maybe goes before an unsure odd name of the list, ${how}`, async () => {
    hunting(atOnce, true); // the Ambush's hunt takes a slower indexer's Sources
    const { id, r, maybe, odd } = film(atOnce === 1 ? 'Winter Ferry' : 'Copper Lighthouse');
    const bad = r('AAAA'), stranger = odd('BBBB'), late = maybe('CCCC');
    reactorSays.set(bad, DEAD);
    const slower = await makeIndexer('Slower', [{ title: late, size: 11, by: 'name' }], { held: true });
    const tried = reactor.prepares.length;
    const entries = await search(id, [await makeIndexer('Fast', [{ title: bad, size: 30 }, { title: stranger, size: 12, by: 'id' }]), slower]);
    const played = plays(entries[0].url);
    await until(() => triedSince(tried).includes(stranger), 'the odd name was checked');
    slower.release();
    assert.equal(await played, late);
  });
}

test('a slower indexer\'s maybe goes before an unsure odd name the hunt has not reached', async () => {
  hunting(1, true);
  const { id, r, maybe, odd } = film('Cedar Bridge');
  const bad = r('AAAA'), stranger = odd('BBBB'), late = maybe('CCCC');
  reactorSays.set(bad, BUSY); // no blocked check, after which the groups alone put it right
  const slower = await makeIndexer('Slower', [{ title: late, size: 11, by: 'name' }], { held: true });
  const fast = await makeIndexer('Fast', [{ title: bad, size: 30 }, { title: stranger, size: 12, by: 'id' }], { heldNzbs: [bad] });
  const from = reactor.prepares.length;
  const entries = await search(id, [fast, slower]);
  const played = plays(entries[0].url);
  await until(() => fast.grabbed.length > 0, 'the sure one is grabbed');
  slower.release();
  await until(() => groupOf(entries).candidates.length === 3, 'the late maybe joined');
  fast.releaseNzbs();
  assert.equal(await played, late);
  assert.deepEqual(triedSince(from), [bad, late]);
});

test('a clicked entry\'s hunt tries a backup indexer\'s maybe before an unsure odd name of the list', async () => {
  const { id, r, maybe, odd } = film('Fog Signal');
  const bad = r('AAAA'), stranger = odd('BBBB'), late = maybe('CCCC');
  reactorSays.set(bad, DEAD);
  const entries = await search(id, [await makeIndexer('Main', [{ title: bad, size: 30 }, { title: stranger, size: 12, by: 'id' }]),
    await makeIndexer('Backup', [{ title: late, size: 11, by: 'name' }], { backup: true })]);
  const from = reactor.prepares.length;
  assert.equal(await plays(entryOf(entries, bad).url), late);
  assert.deepEqual(triedSince(from), [bad, stranger, late], 'the odd name is checked while the backup is asked, and held');
});

test('a clicked entry whose link its indexer took down is dead on that indexer alone: a copy found later on another one is listed and plays', async () => {
  const { id, r } = film('Marble Orchard');
  const gone = r('AAAA');
  const first = await makeIndexer('First', [{ title: gone, size: 20 }], { grab: () => 404 });
  const entries = await search(id, [first]);
  assert.equal(await plays(entryOf(entries, gone).url), undefined, 'the failure video');
  clearSearchCache();
  assert.deepEqual(listed(await search(id, [first])), [], 'dead while that link is all there is');
  clearSearchCache();
  const second = await makeIndexer('Second', [{ title: gone, size: 20 }]);
  const again = await search(id, [first, second]);
  assert.deepEqual(listed(again), [gone]);
  assert.equal(await plays(entryOf(again, gone).url), gone);
  assert.deepEqual([first.grabbed, second.grabbed], [[gone], [gone]], 'the taken down link was not asked for again');
});

// A Release no indexer handed over has not been tried: another indexer's copy of it is. Through Pulse Hunt and a click.
for (const clicked of [false, true]) {
  const who = clicked ? 'a clicked entry\'s hunt' : 'Pulse Hunt';
  const start = (entries: Entry[], title: string) => plays((clicked ? entryOf(entries, title) : entries[0]).url);
  const named = (name: string) => film(`${name} ${clicked ? 'Harvest' : 'Voyage'}`);

  test(`${who}: the indexer refuses every grab, and the backup's copies of the same Releases are tried, in list order`, async () => {
    const { id, r } = named('Silver');
    const [one, two, three] = [r('AAAA'), r('BBBB'), r('CCCC')];
    reactorSays.set(one, DEAD);
    const main = await makeIndexer('Main', offer([one, two, three]), { grab: REFUSES });
    const backup = await makeIndexer('Backup', offer([one, two, three]), { backup: true });
    assert.equal(await start(await search(id, [main, backup]), one), two);
    assert.deepEqual(main.grabbed, [one], 'the indexer that refused is asked once');
    assert.deepEqual(backup.grabbed, [one, two]);
  });

  test(`${who}: a Release whose Health check failed is not hunted again from the backup, one the indexer refused is`, async () => {
    const { id, r } = named('Golden');
    const [one, two, three] = [r('AAAA'), r('BBBB'), r('CCCC')];
    reactorSays.set(one, DEAD);
    const main = await makeIndexer('Main', offer([one, two, three]), { grab: title => (title === one ? undefined : 429) });
    const backup = await makeIndexer('Backup', offer([one, two, three]), { backup: true });
    const from = reactor.prepares.length;
    assert.equal(await start(await search(id, [main, backup]), one), two);
    assert.deepEqual([main.grabbed, backup.grabbed], [[one, two], [two]]);
    assert.deepEqual(triedSince(from), [one, two]);
  });

  test(`${who}: a Release the check could not judge is not hunted again from the backup`, async () => {
    const { id, r } = named('Bronze');
    const [one, two] = [r('AAAA'), r('BBBB')];
    reactorSays.set(one, BUSY).set(two, BUSY);
    const main = await makeIndexer('Main', offer([one, two]), { grab: title => (title === one ? undefined : 429) });
    const backup = await makeIndexer('Backup', offer([one, two]), { backup: true });
    assert.equal(await start(await search(id, [main, backup]), one), undefined, 'the failure video');
    assert.deepEqual([main.grabbed, backup.grabbed], [[one, two], [two]]);
  });

  test(`${who}: the backup refuses too, and each indexer is asked once`, async () => {
    const { id, r } = named('Copper');
    const all = [r('AAAA'), r('BBBB'), r('CCCC')];
    const main = await makeIndexer('Main', offer(all), { grab: REFUSES });
    const backup = await makeIndexer('Backup', offer(all), { backup: true, grab: REFUSES });
    assert.equal(await start(await search(id, [main, backup]), all[0]), undefined, 'the failure video');
    assert.deepEqual([main.grabbed, backup.grabbed], [[all[0]], [all[0]]]);
  });

  test(`${who}: the grabs of the backup's copies count against the hunt's 30`, async () => {
    const { id, r } = named('Iron');
    const all = Array.from({ length: 40 }, (_, i) => r(`G${String(i).padStart(3, '0')}`));
    for (const title of all) reactorSays.set(title, DEAD);
    const sizes = all.map((title, i) => ({ title, size: 40 - i * 0.5 }));
    const main = await makeIndexer('Main', sizes, { grab: REFUSES });
    const backup = await makeIndexer('Backup', sizes, { backup: true });
    assert.equal(await start(await search(id, [main, backup]), all[0]), undefined, 'the failure video');
    assert.deepEqual([main.grabbed, backup.grabbed], [[all[0]], all.slice(0, 29)]);
  });

  test(`${who}: the backup's sure copy of a refused Release goes before the list's maybe, its maybe copy after the backup's sure Source`, async () => {
    const { id, r, maybe } = named('Pewter');
    const refused = r('AAAA'), unsure = maybe('BBBB'), better = r('CCCC');
    reactorSays.set(refused, DEAD).set(better, DEAD);
    const main = await makeIndexer('Main', [{ title: refused, size: 30 }, { title: unsure, size: 15, by: 'name' }], { grab: REFUSES });
    const backup = await makeIndexer('Backup', [{ title: refused, size: 30 }, { title: unsure, size: 15, by: 'name' }, { title: better, size: 8 }], { backup: true });
    assert.equal(await start(await search(id, [main, backup]), refused), unsure);
    assert.deepEqual([main.grabbed, backup.grabbed], [[refused], [refused, better, unsure]]);
  });
}

test('Pulse Hunt, three at a time: the indexer refuses all three grabs, and the backup\'s copies go in list order', async () => {
  hunting(3);
  const { id, r } = film('Crimson Estuary');
  const all = [r('AAAA'), r('BBBB'), r('CCCC'), r('DDDD')];
  reactorSays.set(all[0], DEAD);
  const main = await makeIndexer('Main', offer(all), { grab: REFUSES });
  const backup = await makeIndexer('Backup', offer(all), { backup: true });
  assert.equal(await plays((await search(id, [main, backup]))[0].url), all[1]);
  assert.deepEqual([[...main.grabbed].sort(), backup.grabbed.slice(0, 3).sort()], [all.slice(0, 3), all.slice(0, 3)]);
});

test('an indexer that refuses only after a slower indexer\'s copy joined: that copy is tried', async () => {
  hunting(1, true);
  const { id, r } = film('Velvet Meridian');
  const [one, two] = [r('AAAA'), r('BBBB')];
  const fast = await makeIndexer('Fast', offer([one, two]), { grab: REFUSES, heldNzbs: [one] });
  const slower = await makeIndexer('Slower', offer([one, two]), { held: true });
  const entries = await search(id, [fast, slower]);
  const played = plays(entries[0].url);
  await until(() => fast.grabbed.length > 0, 'the grab is under way');
  slower.release();
  await until(() => groupOf(entries).candidates[1].sources?.length === 2, 'the copies joined');
  fast.releaseNzbs();
  assert.equal(await played, one);
  assert.deepEqual([fast.grabbed, slower.grabbed], [[one], [one]]);
});

test('a clicked entry\'s hunt over a self-redirect: the backup\'s copies are taken up where they were, and none is tried twice', async () => {
  const { id, r } = film('Scarlet Parade');
  const [judged, one, two] = [r('AAAA'), r('BBBB'), r('CCCC')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(judged, BUSY).set(one, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const main = await makeIndexer('Main', offer([judged, one, two]), { grab: title => (title === judged ? undefined : 429) });
  const backup = await makeIndexer('Backup', offer([judged, one, two]), { backup: true });
  const entries = await search(id, [main, backup]);
  const from = reactor.prepares.length;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const first = fetch(entryOf(entries, judged).url, { redirect: 'manual' });
    await until(() => triedSince(from).includes(one), 'the backup\'s copy is checked');
    mock.timers.tick(55_000); // the time a first request may take
    const to = new URL((await first).headers.get('location')!);
    assert.match(to.pathname, /\/play\/stream\//, 'a self-redirect');
    const played = plays(to.href);
    answer(DEAD);
    assert.equal(await played, two);
  } finally { mock.timers.reset(); }
  assert.deepEqual(triedSince(from), [judged, one, two]);
  assert.deepEqual([main.grabbed, backup.grabbed], [[judged, one], [one, two]]);
});

for (const [when, heldNzbs] of [['during the grab its indexer then refuses', true], ['after its indexer said its link is gone', false]] as const) {
  test(`a clicked entry's hunt: a slower indexer's copy that joins ${when} is tried`, async () => {
    const { id, r } = film(heldNzbs ? 'Hidden Causeway' : 'Hollow Beacon');
    const [one, two] = [r('AAAA'), r('BBBB')];
    let answer!: (a: PrepareAnswer) => void;
    reactorSays.set(two, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
    const fast = await makeIndexer('Fast', offer([one, two]), { grab: title => (title !== one ? undefined : heldNzbs ? 429 : 404), heldNzbs: heldNzbs ? [one] : [] });
    const slower = await makeIndexer('Slower', offer([one, two]).slice(0, 1), { held: true });
    const entries = await search(id, [fast, slower]);
    const from = reactor.prepares.length;
    const played = plays(entryOf(entries, one).url);
    const joined = () => groupOf(entries).candidates[0].sources?.length === 2;
    if (heldNzbs) {
      await until(() => fast.grabbed.length > 0, 'the grab is under way');
      slower.release();
      await until(joined, 'the copy joined');
      fast.releaseNzbs();
    } else {
      await until(() => triedSince(from).includes(two), 'the hunt went on to the other release');
      slower.release();
      await until(joined, 'the copy joined');
      answer(DEAD);
    }
    assert.equal(await played, one);
    assert.deepEqual([fast.grabbed, slower.grabbed], [heldNzbs ? [one] : [one, two], [one]]);
  });
}

// A clicked entry's hunt also tries the backup's copy of a Release that another hunt, or an earlier press, found refused or gone.
test('two Device profiles click the same Release, whose indexer refuses it: each plays the backup\'s copy', async () => {
  const { id, r } = film('Twin Lantern');
  const [one, two] = [r('AAAA'), r('BBBB')];
  const main = await makeIndexer('Main', offer([one, two]), { grab: REFUSES, heldNzbs: [one] });
  const backup = await makeIndexer('Backup', offer([one, two]), { backup: true });
  const laptop = await search(id, [main, backup]), tv = await listOf(id, TV);
  const before = playsAsked;
  const presses = [plays(entryOf(laptop, one).url), plays(entryOf(tv, one).url)];
  await until(() => main.grabbed.length > 0 && playsAsked === before + 2, 'the one grab of both is under way');
  main.releaseNzbs();
  assert.deepEqual(await Promise.all(presses), [one, one]);
  assert.deepEqual([main.grabbed, backup.grabbed], [[one], [one]], 'neither hunt asks the indexer that refused again');
});

for (const clicked of [true, false]) {
  test(`${clicked ? 'a clicked entry\'s hunt' : 'Pulse Hunt'} passes a Release another hunt found gone, and plays it once the backup has a copy`, async () => {
    const { id, r } = film(clicked ? 'Lost Compass' : 'Found Compass');
    const [gone, other] = [r('AAAA'), r('BBBB')];
    reactorSays.set(other, BUSY);
    const main = await makeIndexer('Main', offer([gone, other]), { grab: title => (title === gone ? 404 : undefined) });
    const backup = await makeIndexer('Backup', offer([gone]), { backup: true });
    const laptop = await search(id, [main, backup]), tv = await listOf(id, TV);
    assert.equal(await plays(entryOf(laptop, gone).url), gone);
    assert.equal(await plays((clicked ? entryOf(tv, other) : tv[0]).url), gone);
    assert.equal(main.grabbed.filter(title => title === gone).length, 1, 'the taken down link is not asked for again');
  });
}

test('a press left before the backups were asked: the next entry\'s hunt plays the backup\'s copy of the Release the first found gone', async () => {
  const { id, r } = film('Broken Compass');
  const [gone, other] = [r('AAAA'), r('BBBB')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(other, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const main = await makeIndexer('Main', offer([gone, other]), { grab: title => (title === gone ? 404 : undefined) });
  const entries = await search(id, [main, await makeIndexer('Backup', offer([gone]), { backup: true })]);
  const from = reactor.prepares.length;
  const left = new AbortController();
  const first = fetch(entryOf(entries, gone).url, { redirect: 'manual', signal: left.signal }).catch(() => undefined);
  await until(() => triedSince(from).includes(other), 'the first press went on to the other release');
  left.abort();
  await first;
  const before = playsAsked;
  const played = plays(entryOf(entries, other).url);
  await until(() => playsAsked > before, 'the second press waits on the check under way');
  answer(BUSY);
  assert.equal(await played, gone);
});

test('a Release another hunt found bad stays out of a clicked entry\'s hunt, whatever copy the backup has', async () => {
  const { id, r } = film('Rusty Anchor');
  const [bad, other] = [r('AAAA'), r('BBBB')];
  reactorSays.set(bad, DEAD).set(other, BUSY);
  const main = await makeIndexer('Main', offer([bad, other]));
  const backup = await makeIndexer('Backup', offer([bad]), { backup: true });
  const entries = await search(id, [main, backup]);
  assert.equal(await plays(entryOf(entries, bad).url), undefined, 'the failure video');
  assert.equal(await plays(entryOf(entries, other).url), undefined, 'the failure video');
  assert.deepEqual([main.grabbed.filter(title => title === bad), backup.grabbed], [[bad], []]);
});

/** The time a play's first request may take is up: the address its self-redirect goes to. `soFar`: ms passed since it came in. */
const nextRequest = async (first: Promise<Response>, soFar = 0): Promise<string> => {
  mock.timers.tick(55_000 - soFar);
  const to = new URL((await first).headers.get('location')!);
  assert.match(to.pathname, /\/play\/stream\//, 'a self-redirect');
  return to.href;
};
/** How often the Reactor was asked about each release since `from`. */
const checks = (from: number, titles: string[]) => titles.map(t => reactor.prepares.slice(from).filter(p => p.release.title === t).length);

test('over a self-redirect at the end of the list, its last Release is not tried a second time: a slower indexer\'s copy', async () => {
  const { id, r } = film('Violet Lantern');
  const [gone, last] = [r('AAAA'), r('BBBB')];
  let answerGone!: (a: PrepareAnswer) => void, answerLast!: (a: PrepareAnswer) => void;
  reactorSays.set(gone, new Promise<PrepareAnswer>(resolve => { answerGone = resolve; })).set(last, new Promise<PrepareAnswer>(resolve => { answerLast = resolve; }));
  const fast = await makeIndexer('Fast', offer([gone, last]), { grab: title => (title === gone ? 404 : undefined) });
  const slower = await makeIndexer('Slower', offer([gone]), { held: true });
  const entries = await search(id, [fast, slower]);
  const from = reactor.prepares.length;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const first = fetch(entryOf(entries, gone).url, { redirect: 'manual' });
    await until(() => triedSince(from).includes(last), 'the last one is checked');
    slower.release();
    await until(() => groupOf(entries).candidates[0].sources?.length === 2, 'the copy joined');
    answerLast(BUSY);
    await until(() => triedSince(from).includes(gone), 'the copy is checked');
    const played = plays(await nextRequest(first));
    answerGone(DEAD);
    assert.equal(await played, undefined, 'the failure video');
  } finally { mock.timers.reset(); }
  assert.deepEqual(checks(from, [last, gone]), [1, 1]);
});

test('over a self-redirect while the backups are asked, the list\'s last Release is not tried a second time', async () => {
  const { id, r } = film('Violet Harbor');
  const [one, last, better] = [r('AAAA'), r('BBBB'), r('CCCC')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(one, DEAD).set(last, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const backup = await makeIndexer('Backup', offer([better]), { backup: true, held: true });
  const entries = await search(id, [await makeIndexer('Main', offer([one, last])), backup]);
  const from = reactor.prepares.length;
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    const first = fetch(entryOf(entries, one).url, { redirect: 'manual' });
    await until(() => triedSince(from).includes(last), 'the last one is checked');
    mock.timers.tick(50_000);
    answer(BUSY);
    await until(() => backup.asked > 0, 'the backup is asked');
    const next = await nextRequest(first, 50_000), before = playsAsked;
    const played = plays(next);
    await until(() => playsAsked > before, 'the next request came in');
    backup.release();
    assert.equal(await played, better);
  } finally { mock.timers.reset(); }
  assert.deepEqual(checks(from, [last]), [1]);
});

test('over a self-redirect, a Release that came back and that the check then could not judge is not tried again', async () => {
  const { id, r } = film('Violet Orchard');
  const [gone, last, better] = [r('AAAA'), r('BBBB'), r('CCCC')];
  let answerGone!: (a: PrepareAnswer) => void, answerLast!: (a: PrepareAnswer) => void;
  reactorSays.set(gone, new Promise<PrepareAnswer>(resolve => { answerGone = resolve; })).set(last, new Promise<PrepareAnswer>(resolve => { answerLast = resolve; }));
  const fast = await makeIndexer('Fast', offer([gone, last]), { grab: title => (title === gone ? 404 : undefined) });
  const slower = await makeIndexer('Slower', offer([gone]), { held: true });
  const backup = await makeIndexer('Backup', offer([better]), { backup: true, held: true });
  const entries = await search(id, [fast, slower, backup]);
  const from = reactor.prepares.length;
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    const first = fetch(entryOf(entries, gone).url, { redirect: 'manual' });
    await until(() => triedSince(from).includes(last), 'the last one is checked');
    slower.release();
    await until(() => groupOf(entries).candidates[0].sources?.length === 2, 'the copy joined');
    answerLast(BUSY);
    await until(() => triedSince(from).includes(gone), 'the copy is checked');
    mock.timers.tick(50_000);
    answerGone(BUSY);
    await until(() => backup.asked > 0, 'the backup is asked');
    const next = await nextRequest(first, 50_000), before = playsAsked;
    const played = plays(next);
    await until(() => playsAsked > before, 'the next request came in');
    backup.release();
    assert.equal(await played, better);
  } finally { mock.timers.reset(); }
  assert.deepEqual(checks(from, [last, gone]), [1, 1]);
});

test('over a self-redirect while the backups are asked, a maybe that came back still waits for their sure Source', async () => {
  const { id, r, odd } = film('Violet Mountain');
  const [stranger, sure, better] = [odd('AAAA'), r('BBBB'), r('CCCC')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(sure, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const fast = await makeIndexer('Fast', [{ title: sure, size: 30 }, { title: stranger, size: 20, by: 'id' }], { grab: title => (title === stranger ? 404 : undefined) });
  const slower = await makeIndexer('Slower', [{ title: stranger, size: 20, by: 'id' }], { held: true });
  const backup = await makeIndexer('Backup', offer([better]), { backup: true, held: true });
  const entries = await search(id, [fast, slower, backup]);
  const from = reactor.prepares.length;
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try {
    const first = fetch(entryOf(entries, stranger).url, { redirect: 'manual' });
    await until(() => triedSince(from).includes(sure), 'the sure one is checked');
    slower.release();
    await until(() => groupOf(entries).candidates.find(c => c.title === stranger)!.sources?.length === 2, 'the copy joined');
    mock.timers.tick(50_000);
    answer(DEAD);
    await until(() => backup.asked > 0, 'the backup is asked');
    const next = await nextRequest(first, 50_000), before = playsAsked;
    const played = plays(next);
    await until(() => playsAsked > before, 'the next request came in');
    backup.release();
    assert.equal(await played, better);
  } finally { mock.timers.reset(); }
  assert.deepEqual(triedSince(from), [sure, stranger, better], 'the odd name is checked while the backup is asked, and held');
});

test('over a self-redirect on a maybe that came back, a sure Release below it that the check could not judge is not tried again', async () => {
  const { id, r, odd } = film('Violet Meadow');
  const [stranger, sure, unjudged] = [odd('AAAA'), r('BBBB'), r('CCCC')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(sure, DEAD).set(unjudged, BUSY).set(stranger, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const main = await makeIndexer('Main', [{ title: sure, size: 30 }, { title: stranger, size: 20, by: 'id' }], { grab: title => (title === stranger ? 404 : undefined) });
  const backup = await makeIndexer('Backup', [{ title: unjudged, size: 25 }, { title: stranger, size: 20, by: 'id' }], { backup: true });
  const entries = await search(id, [main, backup]);
  const from = reactor.prepares.length;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const first = fetch(entryOf(entries, stranger).url, { redirect: 'manual' });
    await until(() => triedSince(from).includes(stranger), 'the copy is checked');
    const played = plays(await nextRequest(first));
    answer({});
    assert.equal(await played, stranger);
  } finally { mock.timers.reset(); }
  assert.deepEqual(checks(from, [sure, unjudged]), [1, 1]);
});

// The NZB kept for the check can be gone when the prepare asks for it. The indexer is asked again, and its
// link may be gone by then: that is its own link's fault, as at the first grab.
for (const clicked of [false, true]) {
  const who = clicked ? 'a clicked entry\'s hunt' : 'Pulse Hunt';
  const start = (entries: Entry[], title: string) => plays((clicked ? entryOf(entries, title) : entries[0]).url);
  /** An indexer hands over the NZB once, then its link is gone; the check is held until the kept NZB is gone.
   *  Names of their own: an indexer other tests have timed would be asked first. */
  const goneAtPrepare = async (title: string) => {
    let pass!: (a: PrepareAnswer) => void;
    reactorSays.set(title, new Promise<PrepareAnswer>(resolve => { pass = resolve; }));
    let grabs = 0;
    const first = await makeIndexer(`Once ${title}`, [{ title, size: 20 }], { grab: () => (grabs++ === 0 ? undefined : 404) });
    const from = reactor.prepares.length;
    const forgetNzb = async () => {
      await until(() => triedSince(from).includes(title), 'the check is under way');
      await clearNzbCache();
      pass({});
      reactorSays.delete(title);
    };
    return { first, forgetNzb };
  };

  test(`${who}: a link gone when the prepare fetches the NZB again is dead on that indexer alone: a copy found later is listed and plays`, async () => {
    const { id, r } = film(clicked ? 'Faded Beacon' : 'Faded Signal');
    const title = r('AAAA');
    const { first, forgetNzb } = await goneAtPrepare(title);
    const entries = await search(id, [first]);
    const played = start(entries, title);
    await forgetNzb();
    assert.equal(await played, undefined, 'the failure video');
    assert.deepEqual(first.grabbed, [title, title], 'asked for again by the prepare');
    clearSearchCache();
    assert.deepEqual(listed(await search(id, [first])), [], 'dead while that link is all there is');
    clearSearchCache();
    const again = await search(id, [first, await makeIndexer('Second', [{ title, size: 20 }])]);
    assert.deepEqual(listed(again), [title]);
    assert.equal(await start(again, title), title);
    assert.equal(first.grabbed.length, 2, 'the taken down link was not asked for again');
  });

  test(`${who}: a link gone when the prepare fetches the NZB again: another indexer's copy of the Release plays at once`, async () => {
    const { id, r } = film(clicked ? 'Silent Beacon' : 'Silent Signal');
    const title = r('AAAA');
    const { first, forgetNzb } = await goneAtPrepare(title);
    const second = await makeIndexer(`Spare ${title}`, [{ title, size: 20 }]);
    const entries = await search(id, [first, second]);
    await until(() => groupOf(entries).candidates[0].sources?.length === 2, 'both have it');
    const played = start(entries, title);
    await forgetNzb();
    assert.equal(await played, title);
    assert.deepEqual([first.grabbed, second.grabbed], [[title, title], [title]]);
  });
}

for (const clicked of [false, true]) {
  test(`${clicked ? 'a clicked entry\'s hunt' : 'Pulse Hunt'}: a hole in one indexer's NZB is that NZB's alone, and the backup's copy of the Release is tried`, async () => {
    const { id, r } = film(clicked ? 'Broken Mirror' : 'Broken Window');
    const title = r('AAAA');
    reactorSays.set(`Main: ${title}`, badSource('nzb_hole', { sourceOnly: true }));
    const main = await makeIndexer('Main', offer([title]));
    const backup = await makeIndexer('Backup', offer([title]), { backup: true });
    const entries = await search(id, [main, backup]);
    assert.equal(await plays((clicked ? entryOf(entries, title) : entries[0]).url), title);
    assert.deepEqual([main.grabbed, backup.grabbed], [[title], [title]]);
  });
}

for (const [hunt, press] of [['Pulse Hunt', 0], ['a clicked entry', 1]] as const) {
  test(`${hunt}: a film that plays goes on with the same copy after a short break of the provider, and after one that lasts too long another copy is hunted`, async () => {
    const { id, r } = film(`Broken Film ${press}`);
    const entries = await search(id, [await makeIndexer('Main', offer([r('AAAA'), r('BBBB')]))]);
    const video = (await videoOf(entries[press].url))!;
    assert.equal(releaseAt(video), r('AAAA'));
    const ask = () => fetch(video, { redirect: 'manual', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(10_000) });
    assert.equal((await ask()).status, 206);
    const file = video.searchParams.get('path')!;
    reactor.away.set(file, 0);
    const held = ask();
    await until(() => reactor.away.get(file)! >= 3, 'the player is held');
    reactor.away.delete(file);
    assert.equal((await held).status, 206, 'the same copy goes on');
    holdTimes.longestMs = 60;
    reactor.away.set(file, 0);
    const over = await ask();
    assert.equal(over.status, 302);
    assert.equal(await plays(over.headers.get('location')!), r('BBBB'));
    reactor.away.delete(file);
  });
}

// A dropped line. Both hunts: Pulse Hunt's Walk and a clicked entry's walk down the list.
for (const [hunt, press] of [['Pulse Hunt', 0], ['a clicked entry', 1]] as const) {
  test(`${hunt}: the line drops for a moment, so no indexer can be reached: none is crossed off, and the first Source plays once it is back`, async () => {
    const { id, r } = film(`Dropped Line ${press}`);
    const main = await makeIndexer('Main', offer([r('AAAA'), r('BBBB')]));
    const other = await makeIndexer('Other', [{ title: r('CCCC'), size: 5 }]);
    const entries = await search(id, [main, other]);
    await Promise.all([main.down(), other.down()]);
    let seenDown = false;
    const warn = mock.method(console, 'warn', (line: unknown) => { seenDown ||= String(line).includes('No switched-on indexer can be reached'); });
    const played = plays(entries[press].url);
    await until(() => seenDown, 'the line is seen down');
    warn.mock.restore();
    await Promise.all([main.up(), other.up()]);
    assert.equal(await played, r('AAAA'));
    assert.deepEqual(main.grabbed, [r('AAAA')]);
  });

  test(`${hunt}: one indexer alone cannot be reached: it is skipped at once for the rest of the Walk, as ever`, async () => {
    const { id, r } = film(`Single Outage ${press}`);
    const main = await makeIndexer('Main', offer([r('AAAA'), r('BBBB')]));
    const other = await makeIndexer('Other', [{ title: r('CCCC'), size: 5 }]);
    const entries = await search(id, [main, other]);
    await main.down();
    const began = Date.now();
    assert.equal(await plays(entries[press].url), r('CCCC'));
    assert.ok(Date.now() - began < 5000, `no wait for a line that is there: ${Date.now() - began} ms`);
    await main.up();
  });

  test(`${hunt}: a line that stays away ends in the failure video after one wait, not one for each Source`, async () => {
    lineTimes.longestMs = 600;
    const { id, r } = film(`Long Outage ${press}`);
    const main = await makeIndexer('Main', offer([r('AAAA'), r('BBBB')]));
    const others: Indexer[] = [];
    for (const name of ['Two', 'Three', 'Four']) others.push(await makeIndexer(name, [{ title: r(`X${name}`), size: 5 - others.length }]));
    const entries = await search(id, [main, ...others]);
    await Promise.all([main, ...others].map(i => i.down()));
    const began = Date.now();
    assert.equal(await plays(entries[press].url), undefined);
    const took = Date.now() - began;
    assert.ok(took >= 500 && took < 1700, `one wait of 600 ms for 4 indexers: ${took} ms`);
    await Promise.all([main, ...others].map(i => i.up()));
  });

  test(`${hunt}: a grab the dropped line swallowed is asked for once more; an NZB that stops halfway is not`, async () => {
    Object.assign(grabTimes, { nzbMs: 300, againMs: 300 });
    for (const [firstGrab, name, first] of [['silent', 'Swallowed Grab', true], ['stops', 'Halfway Grab', false]] as const) {
      const { id, r } = film(`${name} ${press}`);
      const main = await makeIndexer('Main', offer([r('AAAA'), r('BBBB')]), { firstGrab });
      const other = await makeIndexer('Other', [{ title: r('CCCC'), size: 5 }]);
      const entries = await search(id, [main, other]);
      assert.equal(await plays(entries[press].url), first ? r('AAAA') : r('CCCC'), firstGrab);
      assert.equal(main.grabbed.length, first ? 2 : 1, firstGrab);
    }
  });

  test(`${hunt}: the host a feed names for its NZBs gets the grab and nothing else: only the indexers themselves are looked at`, async () => {
    // It takes the connection and hangs up without an answer. `bare`: connections that asked for nothing.
    let grabs = 0, bare = 0;
    const host = net.createServer(socket => {
      let asked = false;
      socket.on('error', () => {}).once('data', () => { asked = true; grabs++; socket.destroy(); }).once('close', () => { if (!asked) bare++; });
    });
    await new Promise<void>(done => host.listen(0, '127.0.0.1', done));
    try {
      const { id, r } = film(`Named Host ${press}`);
      const main = await makeIndexer('Main', [{ title: r('AAAA'), size: 20 }], { linksTo: `http://127.0.0.1:${(host.address() as AddressInfo).port}` });
      const other = await makeIndexer('Other', [{ title: r('CCCC'), size: 5 }]);
      const entries = await search(id, [main, other]);
      assert.equal(await plays(entries[press].url), r('CCCC'));
      assert.equal(grabs, 2, 'its indexer is there, so the grab was made once more');
      assert.equal(bare, 0);
    } finally {
      host.close();
    }
  });

  test(`${hunt}: a line that drops again right after a long outage is waited for in full`, async () => {
    lineTimes.longestMs = 1000;
    const { id, r } = film(`Second Drop ${press}`);
    const main = await makeIndexer('Main', [{ title: r('AAAA'), size: 20 }]);
    const entries = await search(id, [main]);
    await main.down();
    assert.equal(await plays(entries[press].url), undefined, 'the first outage lasted too long');
    await until(() => playsOpen === 0, 'the first press is over');
    let seenDown = false;
    const warn = mock.method(console, 'warn', (line: unknown) => { seenDown ||= String(line).includes('No switched-on indexer can be reached'); });
    const played = plays(entries[press].url);
    await until(() => seenDown, 'the line is seen down');
    warn.mock.restore();
    await main.up();
    assert.equal(await played, r('AAAA'));
  });
}

// A clicked entry that fails: Pulse Hunt takes over, or nothing else plays (`play.clickedFails`).
const keyOf = (entries: Entry[]): string => envelope(entries[0]).sk as string;
/** The Ambush of this list has its Source ready: a press of Pulse Hunt would play it at once. */
const ambushReady = async (entries: Entry[]): Promise<void> => { await getSessionPromise(keyOf(entries)); };

for (const clickedFails of ['pulse-hunt', 'stop'] as const) {
  test(`a dead entry is clicked while Pulse Hunt has a Source ready: ${clickedFails === 'stop' ? 'with Stop nothing else plays' : 'the ready one plays, with no further download'}`, async () => {
    hunting(1, true);
    configData.play = { ...configData.play!, clickedFails };
    const { id, r } = film(clickedFails === 'stop' ? 'Silent Orchard' : 'Marble Fountain');
    const [ready, between, dead, below] = [r('AAAA'), r('BBBB'), r('CCCC'), r('DDDD')];
    reactorSays.set(dead, DEAD);
    const main = await makeIndexer('Main', offer([ready, between, dead, below]));
    const entries = await search(id, [main]);
    await ambushReady(entries);
    assert.equal(await plays(entryOf(entries, dead).url), clickedFails === 'stop' ? undefined : ready);
    assert.deepEqual(main.grabbed, [ready, dead]);
  });
}

/** Lets what is under way go on: long enough for a grab that would be begun now to reach its indexer. */
const aMoment = () => new Promise<void>(done => setTimeout(done, 80));

test('a clicked entry\'s video arrives while the Ambush is still downloading: nothing starts after that, and the next click uses what it learned', async () => {
  hunting(3, true);
  const { id, r } = film('Lunar Terrace');
  const [slow, healthy, dead, clicked, never] = [r('AAAA'), r('BBBB'), r('CCCC'), r('DDDD'), r('EEEE')];
  const offered = offer([slow, healthy, dead, clicked, never]);
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(dead, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  // The healthy one's first link refuses, so the check has it under the other's.
  const main = await makeIndexer('Main Terrace', offered, { heldNzbs: [slow], grab: title => (title === healthy ? 429 : undefined) });
  const second = await makeIndexer('Second Terrace', offered.slice(1));
  const from = reactor.prepares.length;
  const entries = await search(id, [main, second]);
  await until(() => triedSince(from).includes(healthy) && triedSince(from).includes(dead), 'the Ambush checked two and is downloading the first');
  await aMoment();
  assert.equal(await plays(entryOf(entries, clicked).url), clicked);
  answer(DEAD);
  main.releaseNzbs();
  await aMoment();
  assert.ok(![...main.grabbed, ...second.grabbed].includes(never), 'no other Source is entered');
  const before = [main.grabbed.length, second.grabbed.length];
  assert.equal(await plays(entryOf(entries, healthy).url), healthy);
  assert.deepEqual([main.grabbed.length, second.grabbed.length], before, 'found healthy: not downloaded again');
});

test('one showing makes 30 downloads in all: a press after an Ambush that ran out of them makes no more, the press after it does', async () => {
  hunting(3, true);
  const { id, r } = film('Thirty Windows');
  const titles = Array.from({ length: 34 }, (_, i) => r(`W${String(i).padStart(3, '0')}`));
  const main = await makeIndexer('Main', titles.map((title, i) => ({ title, size: 60 - i })), { grab: () => 404, ambushGrabs: 0 });
  const entries = await search(id, [main]);
  await getSessionPromise(keyOf(entries))?.catch(() => {});
  assert.equal(main.grabbed.length, 30, 'the Ambush, held to no number of its own');
  const last = entryOf(entries, titles[33]);
  assert.equal(await plays(last.url), undefined);
  assert.equal(main.grabbed.length, 30, 'the press on its list is the same showing');
  assert.equal(await plays(last.url), undefined);
  assert.equal(main.grabbed.length, 34, 'that press is over: the next is a new showing');
});

test('one showing makes 30 downloads in all: Pulse Hunt\'s video is gone, and its hunt goes on with what is left of them', async () => {
  const { id, r } = film('Thirty Doors');
  const titles = Array.from({ length: 36 }, (_, i) => r(`D${String(i).padStart(3, '0')}`));
  const good = titles[27];
  const main = await makeIndexer('Main', titles.map((title, i) => ({ title, size: 60 - i })), { grab: title => (title === good ? undefined : 404) });
  const entries = await search(id, [main]);
  const video = (await videoOf(entries[0].url))!;
  assert.equal(releaseAt(video), good);
  assert.equal(main.grabbed.length, 28);
  holdTimes.longestMs = 60;
  const file = video.searchParams.get('path')!;
  reactor.away.set(file, 0);
  const gone = await fetch(video, { redirect: 'manual', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(10_000) });
  assert.equal(gone.status, 302);
  assert.equal(await plays(gone.headers.get('location')!), undefined);
  reactor.away.delete(file);
  assert.equal(main.grabbed.length, 30);
});

test('leaving the player ends the hunt: its check stops and no other Source is tried', async () => {
  const { id, r } = film('Early Exit');
  const [one, two] = [r('AAAA'), r('BBBB')];
  reactorSays.set(one, 'never');
  const main = await makeIndexer('Main', offer([one, two]));
  const entries = await search(id, [main]);
  const from = reactor.prepares.length, stopped = reactor.cancelled.length;
  const player = new AbortController();
  const pressed = fetch(entries[0].url, { redirect: 'manual', signal: player.signal }).catch(() => undefined);
  await until(() => triedSince(from).includes(one), 'the first is checked');
  player.abort();
  await pressed;
  await until(() => reactor.cancelled.length > stopped, 'its check is stopped');
  await aMoment();
  assert.deepEqual(main.grabbed, [one]);
  assert.equal(getSessionPromise(keyOf(entries)), null);
});

test('leaving the player while a copy is being prepared: it finishes, and is ready for the next showing', async () => {
  const { id, r } = film('Late Exit');
  const [one, two] = [r('AAAA'), r('BBBB')];
  let pass!: (a: PrepareAnswer) => void;
  reactorSays.set(one, new Promise<PrepareAnswer>(resolve => { pass = resolve; }));
  const held: string[] = []; // its NZB is asked for again by the prepare, and held then
  const main = await makeIndexer('Main', offer([one, two]), { heldNzbs: held });
  const entries = await search(id, [main]);
  const from = reactor.prepares.length;
  const player = new AbortController();
  const pressed = fetch(entries[0].url, { redirect: 'manual', signal: player.signal }).catch(() => undefined);
  await until(() => triedSince(from).includes(one), 'the first is checked');
  await clearNzbCache();
  held.push(one);
  pass({});
  await until(() => main.grabbed.length === 2, 'the copy is being prepared');
  player.abort();
  await pressed;
  await until(() => playsOpen === 0, 'the player left');
  const session = getSessionPromise(keyOf(entries))!;
  main.releaseNzbs();
  await session;
  assert.equal(await plays(entries[0].url), one);
  assert.deepEqual(main.grabbed, [one, one]);
});

/** What the app's log said while `run` went on. */
const logged = async (run: () => Promise<void>): Promise<string[]> => {
  const lines: string[] = [], real = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')); real(...args); };
  try { await run(); } finally { console.log = real; }
  return lines;
};
const slowLines = (lines: string[]) => lines.filter(l => l.startsWith('⏩ Slow click'));

for (const clickedFails of ['pulse-hunt', 'stop'] as const) {
  test(`a slow clicked entry${clickedFails === 'stop' ? ', with Stop: nothing is prepared beside it, and it plays once ready' : ': Pulse Hunt\'s Source plays, and the clicked one that fails after that is dead and leaves the next list'}`, async () => {
    configData.play = { ...configData.play!, clickedFails, slowClickSeconds: 0.04 };
    configData.devDiagnostics = false; // a setting of the app's: no dev switch
    const { id, r } = film(clickedFails === 'stop' ? 'Patient River' : 'Hasty River');
    const [top, slow] = [r('AAAA'), r('BBBB')];
    let answer!: (a: PrepareAnswer) => void;
    reactorSays.set(slow, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
    const main = await makeIndexer('Main', offer([top, slow]));
    const entries = await search(id, [main]);
    const said = slowLines(await logged(async () => {
      const played = plays(entryOf(entries, slow).url);
      if (clickedFails === 'stop') {
        await aMoment();
        answer({});
        assert.equal(await played, slow);
        assert.deepEqual(main.grabbed, [slow]);
      } else assert.equal(await played, top);
    }));
    if (clickedFails === 'stop') return assert.deepEqual(said, []);
    assert.equal(said.length, 2, said.join('\n'));
    assert.match(said[0], /still preparing after 0\.04 s: Pulse Hunt's next Source is prepared beside it/i);
    assert.match(said[1], /Pulse Hunt's Source was ready first and plays/);
    answer(DEAD);
    await until(() => recall(groupOf(entries).candidates[1], groupOf(entries).context).dead !== undefined, 'it is marked dead');
    clearSearchCache();
    assert.deepEqual(listed(await search(id, [main])), [top]);
  });
}

test('a clicked entry not ready after 5 s, with nothing saved: Pulse Hunt\'s next Source is prepared beside it, and when every other one fails the showing goes back to the clicked one', async () => {
  configData.devDiagnostics = false;
  configData.play = { whenToResolve: 'on-tile-selection' };
  const { id, r } = film('Quiet Glacier');
  const [one, slow, two] = [r('AAAA'), r('BBBB'), r('CCCC')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(slow, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  reactorSays.set(one, DEAD);
  reactorSays.set(two, DEAD);
  const main = await makeIndexer('Main', offer([one, slow, two]));
  const entries = await search(id, [main]);
  const said = slowLines(await logged(async () => {
    const pressedAt = Date.now();
    const played = plays(entryOf(entries, slow).url);
    await until(() => main.grabbed.length > 1, 'another is downloaded', 9000);
    assert.ok(Date.now() - pressedAt >= 4900, `the clicked one had 5 s alone (${Date.now() - pressedAt} ms)`);
    await until(() => [one, two].every(t => main.grabbed.includes(t)), 'the others are tried');
    await aMoment();
    answer({});
    assert.equal(await played, slow);
  }));
  assert.match(said[0], /still preparing after 5 s/i);
  assert.match(said.at(-1)!, /the clicked one plays/);
});

/** Runs as if this many minutes had passed. */
const minutesOn = async <T>(minutes: number, run: () => Promise<T>): Promise<T> => {
  const clock = mock.method(Date, 'now', ((real: () => number) => () => real() + minutes * 60_000)(Date.now));
  try { return await run(); } finally { clock.mock.restore(); }
};

test('Pulse Hunt\'s Source plays for a slow clicked entry: its address keeps that film however long it runs, and a press from a new list is a new one', async () => {
  configData.play = { ...configData.play!, slowClickSeconds: 0.05 };
  const { id, r } = film('Amber Lantern');
  const [top, slow] = [r('AAAA'), r('BBBB')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(slow, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const main = await makeIndexer('Main', offer([top, slow]));
  const entries = await search(id, [main]);
  const { url } = entryOf(entries, slow);
  assert.equal(await plays(url), top);
  answer({});
  await until(() => recall(groupOf(entries).candidates[1], groupOf(entries).context).ready !== undefined, 'the clicked one is ready too');
  assert.equal(await plays(url), top, 'a seek at once');
  assert.equal(await minutesOn(11, () => plays(url)), top, 'a seek 11 minutes in');
  assert.equal(await minutesOn(170, () => plays(url)), top, 'and one near the end of a long film');
  // The viewer opens the title again: the showing is over, so the entry they click is asked for itself.
  const again = await minutesOn(170, () => search(id, [main]));
  assert.equal(await minutesOn(170, () => plays(entryOf(again, slow).url)), slow, 'a press from a new list');
  assert.equal(await minutesOn(171, () => plays(url)), top, 'the first list\'s address still has its own film');
});

test('the film an entry\'s address was given is no longer prepared: the next request for it is a new press, with limits of its own', async () => {
  const { id, r } = film('Copper Lantern');
  const [top, clicked] = [r('AAAA'), r('BBBB')];
  let refuses = true;
  const main = await makeIndexer('Main', offer([clicked]), { grab: () => refuses ? 429 : undefined });
  const other = await makeIndexer('Other', offer([top]));
  const { url } = entryOf(await search(id, [main, other]), clicked);
  const first = await videoOf(url);
  assert.equal(releaseAt(first), top);
  refuses = false; // skipped for the rest of that showing
  reactor.forget(first!.searchParams.get('path')!);
  assert.equal(await minutesOn(11, () => plays(url)), clicked, 'the clicked one is asked for again');
});

test('a slow clicked entry the Ambush is preparing too: the next Source, ready below it, plays once the slow-click time is over', async () => {
  hunting(3, true);
  configData.play = { ...configData.play!, slowClickSeconds: 0.3 };
  const { id, r } = film('Hollow Beacon');
  const [slow, next] = [r('AAAA'), r('BBBB')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(slow, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const main = await makeIndexer('Main', offer([slow, next]));
  const from = reactor.prepares.length;
  const entries = await search(id, [main]);
  await until(() => [slow, next].every(t => triedSince(from).includes(t)), 'the Ambush checks both');
  await aMoment();
  const played = plays(entryOf(entries, slow).url);
  const first = await Promise.race([played, new Promise<string>(done => setTimeout(() => done('still waiting'), 2500))]);
  answer({});
  await played;
  assert.equal(first, next);
  assert.deepEqual([...main.grabbed].sort(), [slow, next], 'neither is downloaded twice');
});

test('a slow clicked entry the Ambush is preparing too, and every other one fails: the showing waits for the clicked one', async () => {
  hunting(3, true);
  configData.play = { ...configData.play!, slowClickSeconds: 0.05 };
  const { id, r } = film('Marble Beacon');
  const [slow, dead] = [r('AAAA'), r('BBBB')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(slow, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  reactorSays.set(dead, DEAD);
  const main = await makeIndexer('Main', offer([slow, dead]));
  const from = reactor.prepares.length, cancelled = reactor.cancelled.length;
  const entries = await search(id, [main]);
  await until(() => [slow, dead].every(t => triedSince(from).includes(t)), 'the Ambush checks both');
  const played = plays(entryOf(entries, slow).url);
  await aMoment();
  await aMoment();
  answer({});
  assert.equal(await played, slow);
  assert.equal(reactor.cancelled.length, cancelled, 'its prepare was never stopped');
});

test('the slow-click time set to 0: the clicked entry is waited for alone', async () => {
  configData.play = { ...configData.play!, slowClickSeconds: 0 };
  const { id, r } = film('Endless Harbor');
  const [top, slow] = [r('AAAA'), r('BBBB')];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(slow, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const main = await makeIndexer('Main', offer([top, slow]));
  const entries = await search(id, [main]);
  const played = plays(entryOf(entries, slow).url);
  await aMoment();
  answer({});
  assert.equal(await played, slow);
  assert.deepEqual(main.grabbed, [slow]);
});

test('a clicked entry\'s blocked check marks as Pulse Hunt\'s does: for every episode, unless the wanted episode alone is bad', async () => {
  const main = await makeIndexer('Main', []);
  const base = main.entry.url.replace(/\/api$/, '');
  const episode = (n: number) => makePlayContext({ manifestKey: LAPTOP, type: 'series', imdbId: 'tt9209999', season: 1, episode: n });
  for (const [name, episodeOnly] of [['Whole.Pack.S01.1080p-AAAA', false], ['One.Hole.S01.1080p-BBBB', true]] as const) {
    reactorSays.set(name, badSource('missing_articles', { episodeOnly }));
    const pack = { nzbUrl: `${base}/nzb/${name}.nzb`, title: name, indexerName: 'Main', isSeasonPack: true };
    await assert.rejects(getOrCreateStream(pack, episode(1)));
    assert.ok(recall(pack, episode(1)).dead, name);
    assert.equal(recall(pack, episode(2)).dead !== undefined, !episodeOnly, name);
  }
});

test('Pulse Hunt\'s video is gone and its backup plays for a clicked entry: a play like any other, and the next request for that entry has the same film', async () => {
  const { id, r } = film('Willow Compass');
  const [first, second, dead] = [r('AAAA'), r('BBBB'), r('CCCC')];
  const main = await makeIndexer('Main', offer([first, second, dead]));
  reactorSays.set(dead, DEAD);
  // Both were played before, so the hunt finds them prepared: the first plays, the second is its backup.
  const before = await search(id, [main]);
  for (const title of [first, second]) assert.equal(await plays(entryOf(before, title).url), title);
  clearSearchCache();
  const entries = await search(id, [main]);
  const video = (await videoOf(entries[0].url))!;
  assert.equal(releaseAt(video), first);
  reactor.forget(video.searchParams.get('path')!);
  const { url } = entryOf(entries, dead);
  const lines = await logged(async () => { assert.equal(await plays(url), second); });
  const played = lines.filter(l => l.includes('"step":"played"'));
  assert.equal(played.length, 1, 'one line says what played');
  assert.ok(played[0].includes(second) && played[0].includes('"source":"Main"'), played[0]);
  const from = reactor.prepares.length;
  assert.equal(await plays(url), second);
  assert.equal(reactor.prepares.length, from, 'nothing is prepared or looked for again');
});

test('one showing makes 30 downloads in all: the Ambush\'s 30th, clicked while it is checked, needs no other and plays', async () => {
  hunting(3, true);
  configData.play = { ...configData.play!, clickedFails: 'stop' }; // the clicked one itself, or nothing
  const { id, r } = film('Thirty Bridges');
  const titles = Array.from({ length: 34 }, (_, i) => r(`B${String(i).padStart(3, '0')}`));
  const last = titles[29];
  let answer!: (a: PrepareAnswer) => void;
  reactorSays.set(last, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
  const main = await makeIndexer('Main', titles.map((title, i) => ({ title, size: 60 - i })), { grab: title => (title === last ? undefined : 404), ambushGrabs: 0 });
  const from = reactor.prepares.length;
  const entries = await search(id, [main]);
  await until(() => triedSince(from).includes(last), 'the Ambush checks its 30th');
  await aMoment();
  const played = plays(entryOf(entries, last).url);
  await aMoment();
  answer({});
  assert.equal(await played, last);
  assert.equal(main.grabbed.length, 30);
});

for (const again of ['a click on what the Ambush is downloading', 'a title opened again after another one, whose Ambush finds the first NZB here'] as const) {
  test(`one showing makes 30 downloads in all: ${again} uses none of them`, async () => {
    hunting(1, true);
    const clicks = again.startsWith('a click');
    const { id, r } = film(clicks ? 'Thirty Lamps' : 'Thirty Ladders');
    const titles = Array.from({ length: 36 }, (_, i) => r(`L${String(i).padStart(3, '0')}`));
    const [first] = titles;
    let answer!: (a: PrepareAnswer) => void;
    reactorSays.set(first, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
    const main = await makeIndexer('Main', titles.map((title, i) => ({ title, size: 60 - i })), { grab: title => (title === first ? undefined : 404), heldNzbs: clicks ? [first] : [], ambushGrabs: 0 });
    const from = reactor.prepares.length;
    let entries = await search(id, [main]);
    await until(() => main.grabbed.length === 1, 'the Ambush is downloading the first');
    let played: Promise<string | undefined> | undefined;
    if (clicks) {
      played = plays(entryOf(entries, first).url);
      await aMoment();
      main.releaseNzbs();
    } else {
      await until(() => reactor.prepares.length > from, 'and checks it');
      await search(film('Another Evening').id, [await makeIndexer('Empty', [])]); // stops the first title's Ambush
      entries = await search(id, [main]);
    }
    await until(() => reactor.prepares.length > from + 1, 'the first is checked a second time');
    answer(DEAD);
    assert.equal(await (played ?? getSessionPromise(keyOf(entries))!.then(() => 'a video', () => undefined)), undefined);
    assert.equal(main.grabbed.length, 30);
  });
}

for (const waiting of [false, true]) {
  test(`a clicked entry that plays from memory ${waiting ? 'leaves the hunt a press of Pulse Hunt waits on' : 'ends the Ambush'}`, async () => {
    const { id, r } = film(waiting ? 'Velvet Harbor' : 'Velvet Meadow');
    const [top, clicked, below] = [r('AAAA'), r('BBBB'), r('CCCC')];
    const main = await makeIndexer('Main', offer([top, clicked, below]));
    assert.equal(await plays(entryOf(await search(id, [main]), clicked).url), clicked);
    let answer!: (a: PrepareAnswer) => void;
    reactorSays.set(top, new Promise<PrepareAnswer>(resolve => { answer = resolve; }));
    hunting(1, true);
    const from = reactor.prepares.length, stopped = reactor.cancelled.length, asked = playsAsked;
    const entries = await search(id, [main]);
    await until(() => triedSince(from).includes(top), 'the Ambush checks the first');
    const pressed = waiting ? plays(entries[0].url) : undefined;
    if (waiting) await until(() => playsAsked > asked, 'the press came');
    await aMoment();
    assert.equal(await plays(entryOf(entries, clicked).url), clicked);
    assert.deepEqual(triedSince(from), [top], 'from memory: not asked for again');
    if (!waiting) await until(() => reactor.cancelled.length > stopped, 'the Ambush\'s check is stopped');
    answer(waiting ? {} : DEAD);
    if (waiting) assert.equal(await pressed, top);
    await aMoment();
    assert.ok(!main.grabbed.includes(below), 'no other Source is tried');
  });
}

/** The title's Ambush came to its end, whatever it found. */
const ambushOver = async (entries: Entry[]) => { await getSessionPromise(keyOf(entries))?.catch(() => {}); };
const GONE = () => 404;

test('an Ambush downloads 3 NZBs from an indexer and ends: no backup asked, no failure, the rest not dead, and a press goes on where it was', async () => {
  hunting(3, true);
  const { id, r } = film('Three Lanterns');
  const titles = Array.from({ length: 10 }, (_, i) => r(`T${i}`));
  const good = titles[6];
  const main = await makeIndexer('Main', offer(titles), { grab: title => (title === good ? undefined : 404) });
  const backup = await makeIndexer('Backup', [{ title: r('BACK'), size: 1 }], { backup: true });
  let entries: Entry[] = [];
  const said = await captureLogs(async () => { entries = await search(id, [main, backup]); await ambushOver(entries); });
  assert.deepEqual([...main.grabbed].sort(), titles.slice(0, 3));
  assert.equal(backup.asked, 0);
  assert.doesNotMatch(said, /play_failed|Exhausted|error/i);
  assert.match(said, /Ambush ended/);
  await ambushOver(await listOf(id));
  assert.equal(main.grabbed.length, 3, 'the title opened again is the same showing');
  const again = await listOf(id);
  assert.deepEqual(listed(again), titles.slice(3), 'those not tried are not dead');

  assert.equal(await plays(again[0].url), good);
  assert.equal(new Set(main.grabbed).size, main.grabbed.length, 'none twice');
  assert.deepEqual([...main.grabbed].sort().slice(0, 7), titles.slice(0, 7));
  assert.equal(backup.asked, 0);
});

test('what an Ambush downloaded counts in the 30 of the press after it, and the next showing\'s Ambush starts at 0', async () => {
  hunting(3, true);
  const { id, r } = film('Thirty Lanterns');
  const titles = Array.from({ length: 40 }, (_, i) => r(`K${String(i).padStart(3, '0')}`));
  const main = await makeIndexer('Main', titles.map((title, i) => ({ title, size: 60 - i })), { grab: GONE });
  const entries = await search(id, [main]);
  await ambushOver(entries);
  assert.equal(main.grabbed.length, 3);
  assert.equal(await plays(entries[0].url), undefined);
  assert.equal(main.grabbed.length, 30);
  await ambushOver(await listOf(id));
  assert.equal(main.grabbed.length, 33);
});

test('an indexer at its number is passed by: the Release is taken from another one, and is ready before a press', async () => {
  hunting(1, true);
  const { id, r } = film('Second Lantern');
  const titles = ['A', 'B', 'C', 'D'].map(g => r(g));
  const shared = titles[3];
  const main = await makeIndexer('Main', offer(titles), { grab: title => (title === shared ? undefined : 404) });
  const second = await makeIndexer('Second', offer(titles).slice(3));
  const entries = await search(id, [main, second]);
  assert.equal((await getSessionPromise(keyOf(entries)))?.sourceTitle, shared);
  assert.deepEqual([main.grabbed, second.grabbed], [titles.slice(0, 3), [shared]]);
});

test('an indexer with a number of its own follows it', async () => {
  hunting(3, true);
  const { id, r } = film('Own Lantern');
  const titles = Array.from({ length: 8 }, (_, i) => r(`N${i}`));
  const main = await makeIndexer('Main', offer(titles), { grab: GONE, ambushGrabs: 5 });
  await ambushOver(await search(id, [main]));
  assert.deepEqual([...main.grabbed].sort(), titles.slice(0, 5));
});

for (const pressed of ['Pulse Hunt', 'a list entry'] as const) {
  test(`a press of ${pressed} lifts the number for an Ambush under way, which goes on`, async () => {
    hunting(3, true);
    const { id, r } = film(pressed === 'Pulse Hunt' ? 'Pressed Lantern' : 'Clicked Lantern');
    const titles = Array.from({ length: 6 }, (_, i) => r(`P${i}`));
    const [slow, good] = [titles[2], titles[5]];
    const main = await makeIndexer('Main', offer(titles), { grab: title => (title === good ? undefined : 404), heldNzbs: [slow] });
    const entries = await search(id, [main]);
    await until(() => main.grabbed.length === 3, 'the Ambush made its 3 downloads');
    await aMoment();
    assert.equal(main.grabbed.length, 3, 'two are gone, one is on its way: no other is asked for');
    const played = plays((pressed === 'Pulse Hunt' ? entries[0] : entryOf(entries, good)).url);
    await until(() => main.grabbed.includes(titles[3]), 'the hunt goes on while the slow one is still on its way');
    main.releaseNzbs();
    assert.equal(await played, good);
    assert.equal(main.grabbed.filter(t => t === slow).length, 1);
  });
}

test('a press lifts the number while a maybe is there from memory: the sure Source that waited is asked for first', async () => {
  const { id, r, maybe } = film('Patient Lantern');
  const [gone, ...sure] = Array.from({ length: 4 }, (_, i) => r(`S${i}`)), ready = maybe('READY');
  const other = await makeIndexer('Other', [{ title: ready, size: 5, by: 'name' }]);
  assert.equal(await plays(entryOf(await search(id, [other]), ready).url), ready);
  hunting(3, true);
  let answer!: (a: PrepareAnswer) => void;
  for (const title of sure.slice(0, 2)) reactorSays.set(title, new Promise<PrepareAnswer>(resolve => { const before = answer; answer = a => { before?.(a); resolve(a); }; }));
  const main = await makeIndexer('Main', offer([gone, ...sure]), { grab: title => (title === gone ? 404 : undefined), heldNzbs: [sure[2]] });
  const from = reactor.prepares.length, entries = await search(id, [main, other]);
  await until(() => sure.slice(0, 2).every(t => triedSince(from).includes(t)), 'the Ambush checks two');
  await aMoment();
  assert.equal(main.grabbed.length, 3);
  const played = plays(entries[0].url);
  await until(() => main.grabbed.includes(sure[2]), 'the one that waited is asked for');
  main.releaseNzbs();
  assert.equal(await played, ready, 'a Source that is only checked does not hold back one that is ready');
  answer(DEAD);
});

test('a list entry of an indexer at its number plays when it is clicked', async () => {
  hunting(3, true);
  const { id, r } = film('Picked Lantern');
  const titles = Array.from({ length: 6 }, (_, i) => r(`Q${i}`));
  const main = await makeIndexer('Main', offer(titles), { grab: title => (title === titles[5] ? undefined : 404) });
  const entries = await search(id, [main]);
  await ambushOver(entries);
  assert.equal(await plays(entryOf(entries, titles[5]).url), titles[5]);
});

test('an NZB that is here already is no download of the Ambush\'s', async () => {
  hunting(1, true);
  const { id, r } = film('Kept Lantern');
  const titles = Array.from({ length: 6 }, (_, i) => r(`H${i}`));
  const here = titles[4];
  const main = await makeIndexer('Main', offer(titles), { grab: GONE });
  const link = `${main.entry.url.replace(/\/api$/, '')}/nzb/${encodeURIComponent(here)}.nzb`;
  cacheNzbContent(link, `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">kept@x</segment></segments></file></nzb>`);
  const entries = await search(id, [main]);
  assert.equal((await getSessionPromise(keyOf(entries)))?.sourceTitle, here, 'found below the indexer\'s number');
  assert.deepEqual(main.grabbed, titles.slice(0, 3));
});
