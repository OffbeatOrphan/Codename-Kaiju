// What the list and Pulse Hunt make of two kinds of title: a special (season 0), whose name, length and air date come
// from TVDB as any other episode's do, and a film TMDB knows no IMDb number of (movie/tmdb:<number>), searched by its TMDB
// number, names and year. Through the routes a player asks: the real server with its
// fakes on loopback (npm run build && npm run build:ui first); every title is made up.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/specials-and-tmdb-films.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './redirect-config.ts';
import { createFakeAnimeLists } from '../integration/parity/fake-anime-lists.mjs';
import { createFakeCinemeta } from '../integration/parity/fake-cinemeta.mjs';
import { createFakeTmdb, TMDB_KEY } from '../integration/parity/fake-tmdb.mjs';
import { createFakeTvdb, TVDB_KEY } from '../integration/parity/fake-tvdb.mjs';
import { assertBytes } from '../integration/parity/bytes.mjs';
import { decodeTileEnvelope } from '../../src/play/redirectHelpers.ts';
import { createReleaseIndexer } from '../integration/ui/release-indexer.mjs';

interface Entry { name: string; title: string; url: string }

const GB = 1024 ** 3;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-specials-films-'));
const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener) => {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tests/fixtures', name), 'utf8'));
let world: any, indexer: any, cinemeta: any, tmdb: any, tvdb: any, token: string, key: string;
/** A special the offline anime lists know as an entry of its own, by a TVDB number and no IMDb number. */
const ANIME = { kitsu: 990201, tvdb: 991201, season: 0, title: 'Tidal Monsters' };
const cinemetaAsked: string[] = [];

before(async () => {
  for (const [from, to] of [['dist', 'dist'], ['ui/dist', 'ui/dist'], ['tests/integration/ui', 'ui-world'], ['tests/integration/parity', 'parity'], ['package.json', 'package.json']]) {
    fs.cpSync(path.join(REPO_ROOT, from), path.join(root, to), { recursive: true });
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  indexer = await createReleaseIndexer(listen);
  cinemeta = await createFakeCinemeta((handler: http.RequestListener) => listen((req, res) => { cinemetaAsked.push(req.url!); handler(req, res); }),
    fixture('cinemeta/movie-tt7286456.json'), fixture('cinemeta/series-tt0804503.json'));
  tmdb = await createFakeTmdb(listen, fixture('tmdb/proof-titles.json'));
  tvdb = await createFakeTvdb(listen, fixture('tvdb/proof-titles.json'));
  const animeLists = await createFakeAnimeLists(listen, path.join(REPO_ROOT, 'tests/fixtures/anime-lists'), [ANIME] as any);
  const lists = ['raw.githubusercontent.com', 'api.github.com', 'github.com'].map((host) => [`https://${host}`, `${animeLists.url}/${host}`]);
  world = await (await import(path.join(root, 'ui-world/world.mjs'))).createUiWorld({
    root,
    config: {
      indexers: [{ name: 'Fake indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true,
        caps: { version: 2, movieSearchParams: ['q', 'imdbid', 'tmdbid'], tvSearchParams: ['q', 'imdbid', 'tmdbid'] } }],
      searchConfig: { tmdbApiKey: TMDB_KEY, tvdbApiKey: TVDB_KEY },
    },
    // AniList is nowhere here: refused at once.
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url, 'https://graphql.anilist.co': 'http://127.0.0.1:9', ...Object.fromEntries(lists) },
    env: { UI_WORLD_TMDB: tmdb.url, UI_WORLD_TVDB: tvdb.url },
  });
  world.backend.useNews(world.news);
  const user = await world.setupUser();
  token = user.token;
  key = user.manifestKey;
});
after(async () => {
  await world?.stop();
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  fs.rmSync(root, { recursive: true, force: true });
});

const list = async (wanted: string, biome = key): Promise<Entry[]> => {
  const res = await fetch(`${world.base}/stremio/${biome}/stream/${wanted}.json`, { signal: AbortSignal.timeout(60_000) });
  assert.equal(res.status, 200, wanted);
  return ((await res.json()) as { streams: Entry[] }).streams;
};
/** Clear cache: the lists saved and the indexers' answers kept for 30 minutes are forgotten, so a title is searched anew. */
const clearCache = async () => {
  const cleared = await fetch(`${world.base}/api/status/clear-cache`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(cleared.status, 200);
};
/** What a list entry's address carries. */
const tileOf = (e: Entry) => decodeTileEnvelope(new URL(e.url).searchParams.get('t') ?? '');
/** The releases a list names, in its order, Pulse Hunt's entry aside. */
const releasesOf = (entries: Entry[]) => entries.map((e) => tileOf(e)?.title).filter(Boolean);
/** What plays at the end of an entry's redirects. */
const played = async (entry: Entry) => {
  let address = entry.url;
  for (let steps = 0; steps < 20; steps++) {
    const { pathname, search } = new URL(address, world.base);
    const res = await fetch(world.base + pathname + search, { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
    if (res.status === 302) { address = res.headers.get('location')!; continue; }
    assert.ok(pathname.endsWith('/play/v'), `${entry.name} plays, not ${res.status} at ${pathname}`);
    return Buffer.from(await res.arrayBuffer());
  }
  throw new Error('no end to the redirects');
};
const media = (tag: string) => Buffer.from(`synthetic bytes of ${tag}, 0123456789abcdefghijklmnopqrstuvwxyz`);
let posted = 0;
/** A release the indexer can offer, its NZB playable. `when`: the searches that find it. */
const release = (title: string, { size = 2 * GB, when }: { size?: number; when?: (search: any) => boolean } = {}) => {
  const tag = `r${++posted}`;
  return { title, size, link: world.backend.addMovie(tag, title, media(tag)), media: media(tag), ...(when ? { when } : {}) };
};
/** A show Cinemeta and TVDB know, with these specials beside its regular episodes. */
const show = (id: string, name: string, specials: object[], regular = [1, 2, 3]) => {
  const episodes = regular.map((episode) => ({ season: 1, episode, aired: `2026-01-0${episode}` }));
  cinemeta.addShow(id, { name, year: '2026', episodes: [...episodes, { season: 0, episode: 1 }] });
  tvdb.addShow(id, name, [...episodes, ...specials]);
};

// --------------------------------------------------------------------------- specials

test('a special of a remade show is told by its name, as any other episode is', async () => {
  show('tt9300001', 'Twice Made Monsters', [{ season: 0, episode: 1, aired: '2026-12-25', name: 'The Frozen Lake' }]);
  tvdb.addNamesake('Twice Made Monsters', '1978');
  const own = release('Twice.Made.Monsters.S00E01.The.Frozen.Lake.1080p.WEB-DL.H.264-OWN');
  const older = release('Twice.Made.Monsters.S00E01.Behind.The.Masks.1080p.WEB-DL.H.264-OLD');
  indexer.offer([own, older]);
  assert.deepEqual(releasesOf(await list('series/tt9300001:0:1')), [own.title]);
});

test('Pulse Hunt finds a special\'s file by its air date, as any other episode\'s', async () => {
  show('tt9300002', 'Dated Monsters', [{ season: 0, episode: 1, aired: '2026-12-25' }, { season: 0, episode: 2, aired: '2026-12-26' }]);
  const title = 'Dated.Monsters.S00.1080p.WEB-DL.H.264-DAY';
  indexer.offer([{ title, size: 4 * GB, link: world.backend.addSeries('dated', title, [
    { season: 0, episode: 2, media: media('the day after'), name: 'Dated.Monsters.2026.12.26' },
    { season: 0, episode: 1, media: media('the day'), name: 'Dated.Monsters.2026.12.25' }]) }]);
  assertBytes(await played((await list('series/tt9300002:0:1'))[0]), media('the day'), 'the special of that day');
});

test('a special\'s own length counts for a Biome\'s size limit; one TVDB gives no length keeps the show\'s, never the other specials\'', async () => {
  show('tt9300003', 'Sized Monsters', [
    { season: 0, episode: 1, aired: '2026-12-25', runtime: 10 }, { season: 0, episode: 2, aired: '2026-12-26', runtime: null }]);
  const profile = await fetch(`${world.base}/api/profiles`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Small files' }) });
  const small = ((await profile.json()) as { key: string }).key;
  const { ANY_PICKS } = await import('../integration/ui/world.mjs');
  const { GB_PER_HOUR } = await import('../../src/biome/picks.ts');
  const limit = Math.max(...GB_PER_HOUR);
  const saved = await fetch(`${world.base}/api/profiles/${small}/picks`, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ picks: { ...ANY_PICKS, maxGbPerHour: limit } }) });
  assert.equal(saved.status, 200);
  // Half an hour's allowance: too much for 10 minutes, so it goes last, and within it for the show's own length.
  const twoOf = (episode: number) => [release(`Sized.Monsters.S00E0${episode}.1080p.WEB-DL.H.264-SMALL`), release(`Sized.Monsters.S00E0${episode}.1080p.WEB-DL.H.264-BIG`, { size: (limit / 2) * 1e9 })];
  for (const [episode, order] of [[1, ['SMALL', 'BIG']], [2, ['BIG', 'SMALL']]] as const) {
    indexer.offer(twoOf(episode));
    assert.deepEqual(releasesOf(await list(`series/tt9300003:0:${episode}`, small)), order.map((group) => `Sized.Monsters.S00E0${episode}.1080p.WEB-DL.H.264-${group}`));
  }
});

test('a special is asked by its number in season 0, never by one counted straight through, which would find a regular episode', async () => {
  show('tt9300004', 'Counted Monsters', [{ season: 0, episode: 1, aired: '2026-12-25', absolute: 590 }]);
  // Only a search counted straight through asks for this one: the first regular episode.
  indexer.offer([release('Counted.Monsters.E01.1080p.WEB-DL.H.264-REGULAR', { when: (s) => / E\d+$/.test(s.q ?? '') })]);
  for (const episode of [1, 7]) { // TVDB does not know the second
    await clearCache(); // both ask for the season's pack
    const from = indexer.searches.length;
    assert.deepEqual(await list(`series/tt9300004:0:${episode}`), []);
    const names = new Set(indexer.searches.slice(from).map((s: any) => s.q).filter(Boolean));
    assert.deepEqual([...names].sort(), ['Counted Monsters S00', `Counted Monsters S00E0${episode}`]);
  }
});

test('a regular episode counts the seasons before it without the specials, and a season TVDB does not know has no facts of it', async () => {
  show('tt9300005', 'Seasoned Monsters', [{ season: 2, episode: 1, aired: '2026-02-01' }, { season: 0, episode: 1, aired: '2025-12-25' }, { season: 0, episode: 2, aired: '2026-12-25' }]);
  indexer.offer([]);
  const from = indexer.searches.length;
  await list('series/tt9300005:2:1');
  assert.deepEqual(indexer.searches.slice(from).map((s: any) => s.q).filter((q: string | null) => / E\d+$/.test(q ?? '')), ['Seasoned Monsters E04']);
  // A show TVDB has only specials of.
  show('tt9300006', 'Special Monsters', [{ season: 0, episode: 1, aired: '2026-12-25' }], []);
  indexer.offer([release('Special.Monsters.S00E01.1080p.WEB-DL.H.264-OWN'), release('Special.Monsters.S01E01.1080p.WEB-DL.H.264-OWN')]
    .map((r, season) => ({ ...r, when: (s: any) => !!s.q?.endsWith(`S0${season}E01`) })));
  const aired = async (season: number) => (await list(`series/tt9300006:${season}:1`)).slice(1).map((e) => tileOf(e)?.aired);
  assert.deepEqual([await aired(0), await aired(1)], [['2026-12-25'], [undefined]]);
});

test('a special of an anime with no IMDb number has its air date too', async () => {
  tvdb.addShowById(ANIME.tvdb, ANIME.title, [{ season: 1, episode: 1, aired: '2026-01-01' }, { season: 0, episode: 1, aired: '2026-12-25' }]);
  indexer.offer([release('Tidal.Monsters.S00E01.1080p.WEB-DL.H.264-OWN')]);
  assert.deepEqual((await list(`series/kitsu:${ANIME.kitsu}:1`)).slice(1).map((e) => tileOf(e)?.aired), ['2026-12-25']);
});

// --------------------------------------------------------------------------- films with a TMDB number only

/** A film TMDB knows, of 2026 unless said otherwise; without an IMDb number unless one is given. */
const film = (id: number, title: string, { imdbId = null, ...how }: { imdbId?: string | null; released?: string; language?: string; original?: string; alternatives?: string[]; genreIds?: number[] } = {}) => {
  tmdb.addFilm(imdbId, { like: 'tt0211915', id, title, language: 'en', released: '2026-05-01', runtime: 100, ...how });
  return `movie/tmdb:${id}`;
};
/** What a list with no kept answers asked: each search of the indexer, and the TMDB, TVDB and Cinemeta requests. */
const askedBy = async (wanted: string) => {
  await clearCache();
  const from = [indexer.searches.length, tmdb.asked.length, tvdb.asked.length, cinemetaAsked.length];
  const entries = await list(wanted);
  return { releases: releasesOf(entries), entries, searches: indexer.searches.slice(from[0]), tmdb: tmdb.asked.slice(from[1]), tvdb: tvdb.asked.slice(from[2]), cinemeta: cinemetaAsked.slice(from[3]) };
};
const byNumber = (s: any) => s.tmdbid !== null, byName = (s: any) => s.q !== null;

test('a film with a TMDB number only is searched by that number, its name and year, and Pulse Hunt plays what either finds', async () => {
  for (const [id, name, when] of [[970001, 'Filed Monsters', byNumber], [970002, 'Named Monsters', byName]] as const) {
    const wanted = film(id, name);
    const own = release(`${name.replace(' ', '.')}.2026.1080p.BluRay.x264-OWN`, { size: 9 * GB, when });
    indexer.offer([own]);
    const seen = await askedBy(wanted);
    assert.deepEqual(seen.searches.map((s: any) => [s.q, s.imdbid, s.tmdbid]).sort(), [[null, null, String(id)], [`${name} 2026`, null, null]].sort());
    assert.deepEqual(seen.releases, [own.title]);
    assert.equal(seen.entries[0].name, 'Pulse Hunt');
    for (const entry of seen.entries) assertBytes(await played(entry), own.media, entry.name);
  }
});

test('the stand-in for its IMDb number reaches no place that expects a real one', async () => {
  const wanted = film(970003, 'Sheltered Monsters');
  tmdb.addNamesake('Some Other Film', '1950-01-01');
  // An odd name filed under the film's number is looked up everywhere the film is known.
  indexer.offer([release('Odd.Creatures.2026.1080p.BluRay.x264-ODD', { when: byNumber })]);
  const seen = await askedBy(wanted);
  assert.deepEqual(seen.cinemeta, []);
  assert.deepEqual([...seen.tmdb, ...seen.tvdb].filter((a: string) => /find|remoteid|tmdb(:|%3A)/i.test(a)), []);
  assert.ok(seen.tmdb.some((a: string) => a.includes('/search/movie')), 'the odd name was looked up');
});

test('another film with the same or a like name is kept out, as for a film with an IMDb number', async () => {
  tmdb.addNamesake('Borrowed Monsters', '2026-02-01');
  // Nothing here is the film, so each list waits for every search.
  indexer.offer([
    release('Mistaken.Monsters.1987.1080p.BluRay.x264-OLDER', { when: byName }),
    release('Mistaken.Monsters.Returns.2026.1080p.BluRay.x264-SEQUEL', { when: byName }),
    release('The.Night.of.Mistaken.Monsters.2026.1080p.BluRay.x264-LONGER', { when: byName }),
    // Filed under the film's number by mistake: TMDB says whose name it is.
    release('Borrowed.Monsters.2026.1080p.BluRay.x264-FILED', { when: byNumber }),
  ]);
  film(970005, 'Mistaken Monsters', { imdbId: 'tt9300010' });
  for (const wanted of [film(970004, 'Mistaken Monsters'), 'movie/tt9300010']) assert.deepEqual((await askedBy(wanted)).releases, [], wanted);
});

test('a film of the same name and another year, filed under the film\'s number, is never sure: Pulse Hunt plays the film', async () => {
  tmdb.addNamesake('Remade Monsters', '1987-02-01');
  film(970011, 'Remade Monsters', { imdbId: 'tt9300013' });
  for (const wanted of [film(970012, 'Remade Monsters'), 'movie/tt9300013']) {
    const filed = (year: number, how = {}) => release(`Remade.Monsters.${year}.1080p.BluRay.x264-Y${year}`, { when: (s) => !byName(s), ...how });
    // Larger, so listed above the film were it as sure.
    const older = filed(1987, { size: 9 * GB }), twoOff = filed(2024, { size: 8 * GB }), own = filed(2026), oneOff = filed(2027, { size: 1 * GB });
    indexer.offer([older, twoOff, own, oneOff]);
    const entries = await list(wanted);
    const marked = entries.filter((e) => e.title.startsWith('CAUTION'));
    assert.deepEqual(releasesOf(marked).sort(), [older.title, twoOff.title], `${wanted}: a year off by one is accepted, one further off is not`);
    assertBytes(await played(entries[0]), own.media, `${wanted}: the film`);
  }
});

test('an anime film with a short name and a TMDB number only is searched by that name, and an odd name is told by it', async () => {
  const wanted = film(970013, 'Eve', { language: 'ja', original: 'イヴ', genreIds: [16] });
  tmdb.addNamesake('Stray Monsters', '2026-02-01');
  // Filed under the film's number by mistake: known as another film's only when the film's own name is.
  indexer.offer([release('Stray.Monsters.2026.1080p.BluRay.x264-FILED', { when: byNumber })]);
  const seen = await askedBy(wanted);
  assert.ok(seen.searches.some((s: any) => s.q === 'Eve 2026'), JSON.stringify(seen.searches));
  assert.deepEqual(seen.releases, []);
});

test('a film TMDB gives no year is asked by its number alone: its name could be any film\'s', async () => {
  const wanted = film(970006, 'Undated Monsters', { released: '', language: 'fr', original: 'Monstres sans date', alternatives: ['Dateless Monsters'] });
  const filed = release('Undated.Monsters.2026.1080p.BluRay.x264-FILED', { when: byNumber });
  indexer.offer([filed, release('Undated.Monsters.1961.1080p.BluRay.x264-OTHER', { when: byName })]);
  const seen = await askedBy(wanted);
  assert.deepEqual(seen.searches.map((s: any) => [s.q, s.tmdbid]), [[null, '970006']]);
  assert.deepEqual(seen.releases, [filed.title]);
});

test('Pulse Hunt pressed after its list is gone searches such a film again and plays it', async () => {
  const wanted = film(970007, 'Patient Monsters');
  const own = release('Patient.Monsters.2026.1080p.BluRay.x264-OWN');
  indexer.offer([own]);
  const [hunt] = await list(wanted);
  assertBytes(await played(hunt), own.media, 'the film, from its list');
  await clearCache();
  const from = indexer.searches.length;
  assertBytes(await played(hunt), own.media, 'the film, searched again');
  assert.ok(indexer.searches.length > from, 'searched again');
});

test('the time to picture of such a film counts its list, as any title\'s', async () => {
  const wanted = film(970010, 'Awaited Monsters');
  indexer.offer([release('Awaited.Monsters.2026.1080p.BluRay.x264-OWN')]);
  const letGo = indexer.hold(), listMs = 1500;
  setTimeout(letGo, listMs);
  await played((await list(wanted))[0]);
  const status = await fetch(`${world.base}/api/status`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json()) as any;
  const play = status.plays.find((p: any) => p.release?.startsWith('Awaited.Monsters'));
  assert.ok(play?.seconds >= listMs / 1000, JSON.stringify(status.plays));
});

test('a film with an IMDb number is searched by it, asked for by either number, and with no request more', async () => {
  film(970008, 'Numbered Monsters', { imdbId: 'tt9300011' });
  indexer.offer([]);
  const searches = (seen: { searches: any[] }) => seen.searches.map((s) => `q=${s.q} imdbid=${s.imdbid} tmdbid=${s.tmdbid}`).sort();
  const seen = await askedBy('movie/tt9300011');
  const asked = searches(seen);
  assert.deepEqual([...seen.cinemeta, ...seen.tmdb, ...seen.tvdb].sort(), [
    '/meta/movie/tt9300011.json', 'GET /3/find/tt9300011?external_source=imdb_id', 'GET /3/find/tt9300011?external_source=imdb_id',
    'GET /3/movie/970008?append_to_response=release_dates%2Calternative_titles',
  ], 'looked up as before films without one were searched');
  assert.ok(asked.some((s) => s.includes('imdbid=9300011')), asked.join(', '));
  assert.deepEqual(searches(await askedBy('movie/tmdb:970008')), asked);
  // One without costs an indexer one request less: there is no IMDb number to ask by.
  assert.equal((await askedBy(film(970009, 'Unnumbered Creatures'))).searches.length, asked.length - 1);
});

test('nothing is searched for a film TMDB does not have or answer for, nor for a show with neither an IMDb nor a TVDB number', async () => {
  tmdb.addShow('tt9300012', { like: 'tt10919420', id: 970010, name: 'Nowhere Monsters', original: 'Nowhere Monsters', firstAired: '2026-01-01', externalIds: { imdb_id: null, tvdb_id: null } });
  indexer.offer([release('Nowhere.Monsters.S01E01.1080p.WEB-DL.H.264-ANY')]);
  for (const wanted of ['movie/tmdb:970099', 'series/tmdb:970010:1:1']) {
    const seen = await askedBy(wanted);
    assert.deepEqual([seen.entries, seen.searches], [[], []], wanted);
  }
});
