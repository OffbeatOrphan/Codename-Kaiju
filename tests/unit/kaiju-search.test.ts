// Kaiju Search: every indexer is asked by ID (the IDs its caps list) and by
// name at once; the answers are merged and each Source is listed once, then sorted by Search Flow.
// The fake indexers answer like a Newznab indexer: `t=movie` / `t=tvsearch` with an ID it supports, `t=search` with
// `q`, and an error for an ID its caps do not list and for `t=caps`.
// Run: npm run test:unit
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import axios from 'axios';
import { configData } from '../../src/config/index.ts';
import { indexerSearch, kaijuSearch, type SearchContext } from '../../src/addon/searchOrchestrator.ts';
import { listRuleOf, withListRule } from './list-rule-of.ts';
import { mergeFound, type FoundBy } from '../../src/addon/kaijuSearch.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { CAPS_VERSION } from '../../src/config/capsMigration.ts';
import { captureLogs } from './capture-logs.ts';

interface Asked { indexer: string; t: string; ids: Record<string, string>; q?: string }

const item = (title: string, guid: string) =>
  `<item><title>${title}</title><guid>${guid}</guid><link>http://idx.invalid/getnzb/${guid}.nzb</link>`
  + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><enclosure url="http://idx.invalid/getnzb/${guid}.nzb" length="4000000000" type="application/x-nzb"/></item>`;
const rss = (items: string[]) => `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">`
  + `<channel><newznab:response offset="0" total="${items.length}"/>${items.join('')}</channel></rss>`;
const ERROR = `<?xml version="1.0"?><error code="201" description="Incorrect parameter"/>`;

/** One fake indexer: `byId` answers an ID query (keyed by the id param it was asked with), `byName` a name query. It
 *  holds every answer until it has been asked both ways (or `waitMs`, 1.5 s, passed: then `late` is called), so asking
 *  one way after the other is seen. */
function fakeIndexer(name: string, supports: string[], byId: Record<string, string[]>, byName: string[] | Record<string, string[]>, asked: Asked[],
  late = () => {}, waitMs = 1500) {
  const held: (() => void)[] = [];
  let sawId = false, sawName = false;
  const release = () => { if (sawId && sawName) held.splice(0).forEach(go => go()); };
  const server = http.createServer((req, res) => {
    const p = new URL(req.url ?? '', 'http://x').searchParams;
    const t = p.get('t') ?? '';
    // Codename: Kaiju asks an indexer with unknown caps for them in the background: this one's cannot be read, so it stays asked by IMDb
    if (t === 'caps') { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end(ERROR); return; }
    const ids = Object.fromEntries([...p].filter(([k]) => /^(imdb|tmdb|tvdb|tvmaze)id$/.test(k)));
    asked.push({ indexer: name, t, ids, q: p.get('q') ?? undefined });
    let body: string;
    if (t === 'search') {
      sawName = true;
      const named = Array.isArray(byName) ? byName : byName[p.get('q') ?? ''] ?? [];
      body = rss(named.map(r => item(r, guidOf(name, r, byName))));
    }
    else if ((t === 'movie' || t === 'tvsearch') && Object.keys(ids).length > 0 && Object.keys(ids).every(k => supports.includes(k))) {
      sawId = true;
      body = rss(Object.keys(ids).flatMap(k => byId[k] ?? []).map(r => item(r, guidOf(name, r, byName))));
    } else body = ERROR;
    const answer = () => { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end(body); };
    held.push(answer);
    release();
    setTimeout(() => { const i = held.indexOf(answer); if (i >= 0) { held.splice(i, 1); late(); answer(); } }, waitMs);
  });
  return server;
}

/** The same release keeps its guid and link whichever way it was found (a Newznab indexer's guid is the release's). */
function guidOf(indexer: string, release: string, byName: string[] | Record<string, string[]>): string {
  const i = (Array.isArray(byName) ? byName : Object.values(byName).flat()).indexOf(release);
  return i >= 0 ? `${indexer}-n${i}` : `${indexer}-id-${release.length}`;
}

/** Run a search with its console output kept off the test runner's stdout (a search logs a lot). */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  let out: T | undefined;
  await captureLogs(async () => { out = await fn(); });
  return out as T;
}

const servers: http.Server[] = [];
async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
}
after(() => servers.forEach(s => s.close()));

const saved = { indexers: configData.indexers, searchConfig: configData.searchConfig, devDiagnostics: configData.devDiagnostics };
after(() => Object.assign(configData, saved));
beforeEach(() => {
  configData.searchConfig = {};
  configData.devDiagnostics = false;
});

const matrix: SearchContext = { type: 'movie', imdbId: 'tt0133093', title: 'The Matrix', year: '1999', isAnime: false };
const BOTH = 'The.Matrix.1999.1080p.BluRay.x264-GRP';
const ID_ONLY = 'TheMatrix.1999.2160p.UHD.Remux-XYZ'; // the strict rule does not fit its name: a maybe only the ID finds
const NAME_ONLY = 'The.Matrix.1999.720p.WEB-DL.AAC-ABC';

test('every indexer is asked by ID and by name at once; a Source found both ways is listed once, one only an ID finds and one only a name finds both appear', async () => {
  const asked: Asked[] = [];
  // An order, not a time: no answer went out on the fake's fallback (10 s here), only once both ways were asked.
  let alone = false;
  const url = await listen(fakeIndexer('Ninja', ['imdbid'], { imdbid: [BOTH, ID_ONLY] }, [BOTH, NAME_ONLY], asked, () => { alone = true; }, 10_000));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];

  const results = await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  assert.equal(alone, false, 'both ways were asked at once: the fake answered as soon as it had seen both');

  assert.deepEqual(asked.map(a => [a.t, a.ids, a.q]).sort(), [['movie', { imdbid: '0133093' }, undefined], ['search', {}, 'The Matrix 1999']]);
  assert.deepEqual(results.map(r => r.title).sort(), [BOTH, NAME_ONLY, ID_ONLY].sort());
  const found = Object.fromEntries(results.map(r => [r.title, r.foundBy]));
  assert.deepEqual(found, { [BOTH]: ['id:imdb', 'name:main'], [ID_ONLY]: ['id:imdb'], [NAME_ONLY]: ['name:main'] });
});

// Found-by names the exact way: the ID kind, or the name with where it came from (its tag in the title lookup's
// Other names) and, for an episode, its numbering: in its season (SxxEyy) or counted straight through (absolute).
const frieren: SearchContext = {
  type: 'series', imdbId: 'tt22248376', title: 'Frieren', season: 1, episode: 5, isAnime: true,
  otherNames: { list: [{ name: 'Sousou no Frieren', from: 'cinemeta', ask: 'asked' }], atOnce: true },
};
const BY_MAIN = 'Frieren.S01E05.1080p.WEB-DL.AAC2.0.H.264-VARYG';
const BY_OTHER = 'Sousou.no.Frieren.S01E05.1080p.WEB-DL.AAC2.0.H.264-SubsPlease';

test('a Source found by an other name is named by where that name came from, and an episode by its numbering', async () => {
  const url = await listen(fakeIndexer('Ninja', ['imdbid'], { imdbid: [BY_MAIN] },
    { 'Frieren S01E05': [BY_MAIN], 'Sousou no Frieren S01E05': [BY_OTHER] }, []));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q', 'imdbid'] } }];
  const results = await quiet(() => indexerSearch(frieren, listRuleOf(frieren)));
  assert.deepEqual(Object.fromEntries(results.map(r => [r.title, r.foundBy])),
    { [BY_MAIN]: ['id:imdb', 'name:main:season'], [BY_OTHER]: ['name:cinemeta:season "Sousou no Frieren"'] });
});

test('an episode found only by its number counted straight through is named by that numbering', async () => {
  const straight = 'Frieren.E15.1080p.WEB-DL.AAC2.0.H.264-VARYG';
  const url = await listen(fakeIndexer('Ninja', [], {}, { 'Frieren E15': [straight] }, []));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q'] } }];
  const results = await quiet(() => indexerSearch(...withListRule({ ...frieren, season: 2, episode: 3, absoluteEpisodeNumber: 15, isAnime: false, otherNames: undefined })));
  assert.deepEqual(results.map(r => [r.title, r.foundBy]), [[straight, ['name:main:absolute']]]);
});

test('the ID search asks with every ID the indexer supports; an indexer whose caps are unknown is asked by IMDb', async () => {
  const asked: Asked[] = [];
  const both = await listen(fakeIndexer('Both', ['imdbid', 'tmdbid'], { imdbid: [BOTH], tmdbid: [BOTH] }, [NAME_ONLY], asked));
  const plain = await listen(fakeIndexer('Plain', ['imdbid'], { imdbid: [BOTH] }, [NAME_ONLY], asked));
  configData.indexers = [
    { name: 'Both', url: both, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid', 'tmdbid'], tvSearchParams: [] } },
    { name: 'Plain', url: plain, apiKey: 'k', enabled: true },
  ];
  const results = await quiet(() => indexerSearch(...withListRule({ ...matrix, animeResolvedIds: { tmdbId: '603' } })));

  // In any order: the two asks of one indexer go out side by side.
  const idAsks = asked.filter(a => a.t === 'movie').map(a => [a.indexer, a.ids]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  assert.deepEqual(idAsks, [['Both', { imdbid: '0133093' }], ['Both', { tmdbid: '603' }], ['Plain', { imdbid: '0133093' }]]);
  assert.deepEqual(asked.filter(a => a.t === 'search').map(a => a.indexer).sort(), ['Both', 'Plain']);
  assert.deepEqual(results.map(r => `${r.indexerName}: ${r.title}`).sort(), [
    `Both: ${BOTH}`, `Both: ${NAME_ONLY}`, `Plain: ${BOTH}`, `Plain: ${NAME_ONLY}`,
  ], 'found by two IDs, listed once per indexer');
});

// Only an IMDb ID is looked up: an anime film the lists give no IMDb ID is searched by the IDs it came with and by name.
test('a film with no IMDb ID is searched by its TMDB ID and by name, and TVDB is not asked for it', async () => {
  const asked: Asked[] = [], tvdb: string[] = [];
  const url = await listen(fakeIndexer('Ninja', ['imdbid', 'tmdbid', 'tvdbid'], { tmdbid: [BOTH] }, [NAME_ONLY], asked));
  configData.searchConfig = { tvdbApiKey: 'k' };
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid', 'tmdbid', 'tvdbid'], tvSearchParams: ['q'] } }];
  const watch = axios.interceptors.request.use(cfg => {
    if (!cfg.url?.includes('thetvdb.com')) return cfg;
    tvdb.push(cfg.url);
    throw new Error('TVDB is not reached from this test');
  });
  try { await quiet(() => indexerSearch(...withListRule({ ...matrix, imdbId: 'kitsu:1234', animeResolvedIds: { tmdbId: '603' } }))); } finally { axios.interceptors.request.eject(watch); }
  assert.deepEqual(asked.filter(a => a.t === 'movie').map(a => a.ids), [{ tmdbid: '603' }]);
  assert.ok(asked.some(a => a.t === 'search'), 'and by name');
  assert.deepEqual(tvdb, [], 'TVDB asked nothing');
});

// Caps replies as indexers sent them (tests/fixtures/indexer-caps/README.md): DrunkenSlug's and NinjaCentral's `t=caps`,
// and DrunkenSlug's answer to a wrong key, a Newznab <error> sent with HTTP 200.
const capsFixture = (name: string) => fs.readFileSync(new URL(`../fixtures/indexer-caps/${name}`, import.meta.url), 'utf8');
const DS_CAPS = capsFixture('drunkenslug-caps.xml');
const NINJA_CAPS = capsFixture('ninjacentral-caps.xml');
const WRONG_KEY = capsFixture('drunkenslug-error-wrong-key.xml');
const serve = (body: string) => listen(http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
  res.end(body);
}));

test("caps read from an indexer's reply list the IDs each kind of search takes", async () => {
  const fromDs = await quiet(() => serve(DS_CAPS).then(url => fetchIndexerCaps(url, 'k', true)));
  assert.deepEqual(fromDs, { version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid'],
    tvSearchParams: ['q', 'vid', 'tvdbid', 'traktid', 'rid', 'tvmazeid', 'imdbid', 'tmdbid', 'season', 'ep'] });
  const fromNinja = await quiet(() => serve(NINJA_CAPS).then(url => fetchIndexerCaps(url, 'k', true)));
  assert.deepEqual(fromNinja, { version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid', 'genre'],
    tvSearchParams: ['q', 'rid', 'tvdbid', 'imdbid', 'tvmazeid', 'season', 'ep'] });
});

test('an indexer whose caps say a kind of search is not available (available="no") is asked by name only, not by IMDb', async () => {
  const asked: Asked[] = [];
  const noIds = await listen(fakeIndexer('NoIds', [], {}, [NAME_ONLY], asked)); // it refuses every ID query
  const reply = DS_CAPS.replace('<movie-search available="yes" supportedParams="q,imdbid"/>',
    '<movie-search available="no" supportedParams=""/>'); // the shape of its own audio-search line
  const fetched = await quiet(() => serve(reply).then(url => fetchIndexerCaps(url, 'k', true)));
  assert.deepEqual(fetched.movieSearchParams, []);
  assert.equal(fetched.version, CAPS_VERSION, 'marked as read by this reader: its empty list means not available');
  configData.indexers = [{ name: 'NoIds', url: noIds, apiKey: 'k', enabled: true, caps: fetched }];

  const results = await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));

  assert.deepEqual(asked.map(a => [a.t, a.ids]), [['search', {}]]);
  assert.deepEqual(results.map(r => r.title), [NAME_ONLY]);
});

test('caps saved before caps were marked read (legacy, no version) read an empty list as unknown: asked by IMDb', async () => {
  const asked: Asked[] = [];
  const url = await listen(fakeIndexer('Legacy', ['imdbid'], { imdbid: [BOTH] }, [NAME_ONLY], asked));
  // the old parser stored unreadable caps (a Newznab <error>, no <searching> block) as empty lists
  configData.indexers = [{ name: 'Legacy', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: [], tvSearchParams: [] } }];
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  assert.deepEqual(asked.filter(a => a.t === 'movie').map(a => a.ids), [{ imdbid: '0133093' }]);
});

test('caps that cannot be read stay unknown, so the indexer is still asked by IMDb', async () => {
  // a Newznab <error> sent with HTTP 200 (a wrong key, a reached limit) holds no caps: the fetch fails, nothing is kept
  await assert.rejects(quiet(() => serve(WRONG_KEY).then(url => fetchIndexerCaps(url, 'k', true))),
    /error 403: Incorrect user credentials \(wrong API key\)/);
  // a kind whose line names no supportedParams is unknown, not "no ID"
  const noParams = DS_CAPS.replace('<movie-search available="yes" supportedParams="q,imdbid"/>', '<movie-search available="yes"/>');
  const fetched = await quiet(() => serve(noParams).then(url => fetchIndexerCaps(url, 'k', true)));
  assert.equal(fetched.movieSearchParams, undefined);

  const asked: Asked[] = [];
  const url = await listen(fakeIndexer('Unread', ['imdbid'], { imdbid: [BOTH] }, [NAME_ONLY], asked));
  configData.indexers = [{ name: 'Unread', url, apiKey: 'k', enabled: true, caps: fetched }];
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  assert.deepEqual(asked.filter(a => a.t === 'movie').map(a => a.ids), [{ imdbid: '0133093' }]);
});

// Search Flow decides what a name search keeps: the loose rule keeps, and a release the
// strict rule passes is kept even where the loose rule would drop it. Real release names from the shared table.
test('a name search keeps a release the strict rule passes though the loose rule drops it; a wrong title is still dropped', async () => {
  const asked: Asked[] = [];
  const reacher = 'REACHER.TV.S01E01.Welcome.to.Margrave.1080p.AMZN.WEB-DL.DDP5.1.H.265-NINJACENTRAL'; // strict pass, loose drop
  const wrong = 'Jack.Reacher.Never.Go.Back.2016.1080p.BluRay.x264-SPARKS';
  const url = await listen(fakeIndexer('Ninja', [], {}, [reacher, wrong], asked));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q'] } }];
  const results = await quiet(() => indexerSearch(...withListRule({ type: 'series', imdbId: 'tt9288030', title: 'Reacher', year: '2022', season: 1, episode: 1, isAnime: false })));
  assert.deepEqual(asked.map(a => [a.t, a.q]), [['search', 'Reacher S01E01']], 'caps that list no ID: asked by name only');
  assert.deepEqual(results.map(r => r.title), [reacher]);
});

// A show posted in files of several episodes: no episode search finds S04E29 inside S04E28E29E30, only the season's
// search does. Real release names, from the indexers' answers for Tom & Jerry Kids Show S04E29.
const kidsShow: SearchContext = { type: 'series', imdbId: 'tt0198254', title: 'Tom & Jerry Kids Show', year: '1990', season: 4, episode: 29, episodesInSeason: 39, isAnime: false };
const CHAINED = 'Tom.and.Jerry.Kids.Show.S04E28E29E30.Bride.of.McWolfenstein..Hillbilly.Hootenanny..El.Smoocho.MULTI.1080p.HMAX.WEB-DL.DDP2.0.H.264-AndreMor';
const RANGE = 'Tom and Jerry Kids Show (1990) - S04E28-E30 - Bride of McWolfenstein and Hillbilly Hootenanny and El Smoocho [HMAX][WEBDL-1080p][EAC3 2.0][x264]-AndreMor';
const SEASON_4 = 'Tom..Jerry.Kids.Show.1990.S04.1080p.AMZN.UPSCALE.WEB.AAC.2.0.H.265-tokar86a'; // its & dropped
const OTHER_EPISODES = [
  'Tom.and.Jerry.Kids.Show.S04E31E32E33.Droopy.Hockey..Hawkeye.Tom..No.Tom.Like.the.Present.MULTI.1080p.HMAX.WEB-DL.DDP2.0.H.264-AndreMor',
  'Tom and Jerry Kids Show (1990) - S04E25-E27 - Mutton for Punishment and Cat Counselor Cal and Termite Terminator [HMAX][WEBDL-1080p][EAC3 2.0][x264]-AndreMor',
  'Tom and Jerry Kids Show (1990) - S04E18 - Droopnet [HDTV-1080p][AAC 1.0][h265]',
  'Tom.and.Jerry.Kids.Show.S03E28E29E30.1080p.HMAX.WEB-DL.DDP2.0.H.264-AndreMor', // invented: another season
  'Tom.and.Jerry.Kids.Show.S04E28E30.1080p.HMAX.WEB-DL.DDP2.0.H.264-AndreMor', // invented: a chain that leaves 29 out
];

for (const [how, supports] of [['by name only', []], ['by ID and by name', ['imdbid']]] as const) {
  test(`the season's search keeps a file of several episodes that holds the episode, as no season pack, its size shared by its own episodes (asked ${how})`, async () => {
    const url = await listen(fakeIndexer('Ninja', [...supports], {}, { 'Tom & Jerry Kids Show S04': [CHAINED, RANGE, SEASON_4, ...OTHER_EPISODES] }, []));
    configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q', ...supports] } }];
    const results = await quiet(() => indexerSearch(...withListRule(kidsShow)));
    const listed = Object.fromEntries(results.map(r => [r.title, { pack: r.isSeasonPack ?? false, perEpisode: r.estimatedEpisodeSize }]));
    assert.deepEqual(listed, {
      [CHAINED]: { pack: false, perEpisode: 1333333333 }, // 4 GB over the file's 3 episodes
      [RANGE]: { pack: false, perEpisode: 1333333333 },
      [SEASON_4]: { pack: true, perEpisode: 102564103 }, // the fake's 4 GB over the season's 39 episodes
    });
  });
}

test("the season's search under an other name of the show keeps a file of several episodes too, and the list holds it, sure", async () => {
  // As in the play that found nothing: only the search `Tom and Jerry Kids Show S04` gave the files.
  const asked: Asked[] = [];
  const url = await listen(fakeIndexer('Ninja', [], {}, { 'Tom and Jerry Kids Show S04': [CHAINED, ...OTHER_EPISODES] }, asked));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q'] } }];
  const otherNames = { list: [{ name: 'Tom and Jerry Kids Show', from: 'tmdb' as const, ask: 'asked' as const }], atOnce: false };
  const [ctx, rule] = withListRule({ ...kidsShow, otherNames });
  const listed = await quiet(async () => rule.keeps(await indexerSearch(ctx, rule)));
  assert.deepEqual(listed.map(r => [r.title, r.isSeasonPack ?? false, r.flow]), [[CHAINED, false, 'sure']], asked.map(a => a.q).join(' | '));
});

// Extra proof: a release that fits another TMDB/TVDB name of the title is kept, and sure. Real release names
// from the shared table: Blow Out (1981) as released in Germany, under TMDB's German title.
test('a name search keeps a release that fits another TMDB/TVDB name of the title', async () => {
  const german = 'Blow.Out.Der.Tod.loescht.alle.Spuren.1981.German.EAC3.DL.1080p.BluRay.x265-VECTOR'; // neither rule on "Blow Out"
  const url = await listen(fakeIndexer('Ninja', [], {}, [german], []));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q'] } }];
  const blowOut: SearchContext = { type: 'movie', imdbId: 'tt0082085', title: 'Blow Out', year: '1981', isAnime: false };
  assert.deepEqual(await quiet(() => indexerSearch(blowOut, listRuleOf(blowOut))), [], 'without the other name it is dropped');
  const results = await quiet(() => indexerSearch(...withListRule({ ...blowOut, otherNames: { list: [{ name: 'Blow Out - Der Tod löscht alle Spuren', from: 'tmdb', ask: 'proof' }], atOnce: false } })));
  assert.deepEqual(results.map(r => r.title), [german]);
});

// With the dev switch on, a `search` step line per indexer and way of asking: what it was asked, how many
// results came back, how many stayed, and each result sure / maybe / dropped with why (a kept one with its size, for
// the indexer table's Release rule); and a line whenever the strict
// rule alone would have left nothing. With it off, none: a release logs what it logs today.
const searchLines = (logs: string) => logs.split('\n').map(l => parseStepLine(l)).filter((r): r is NonNullable<typeof r> => r?.step === 'search');
const WRONG = 'The.Matrix.Resurrections.2021.1080p.WEB-DL.DDP5.1.Atmos.H.264-FLUX';

test('with the dev switch off, a search writes no search line', async () => {
  const url = await listen(fakeIndexer('Ninja', ['imdbid'], { imdbid: [BOTH, ID_ONLY] }, [BOTH, NAME_ONLY, WRONG], []));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];
  const logs = await captureLogs(() => kaijuSearch(matrix, listRuleOf(matrix)));
  assert.deepEqual(searchLines(logs), []);
  assert.doesNotMatch(logs, /"dev":true/);
});

test('with the dev switch on, a search line per indexer and way of asking, each result sure, maybe or dropped with why', async () => {
  configData.devDiagnostics = true;
  const url = await listen(fakeIndexer('Ninja', ['imdbid'], { imdbid: [BOTH, ID_ONLY] }, [BOTH, NAME_ONLY, WRONG], []));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'SECRETKEY123', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];
  // The lines are the whole answer's: the list may go out before the indexer's last search.
  const logs = await captureLogs(async () => { await (await kaijuSearch(matrix, listRuleOf(matrix))).late; });
  const lines = searchLines(logs).map(({ t, ms, ...rest }) => rest);
  assert.deepEqual(lines, [
    // The title's other names as the search received them: none here.
    { step: 'search', ok: true, title: 'The Matrix', dev: true, other_names: [], at_once: false },
    // `flow_sure` and `flow_maybe` count Search Flow's marks of what the way found, not what the list keeps.
    { step: 'search', source: 'Ninja', ok: true, title: 'The Matrix', dev: true, way: 'id:imdb', asked: ['imdb'], count: 2, kept: 2, flow_sure: 2, flow_maybe: 0, results: [
      { release: BOTH, size: 4000000000, flow: 'sure', why: 'the name and year fit' },
      // A maybe by its name the loose rule keeps, which the ID search returned: sure by extra proof.
      { release: ID_ONLY, size: 4000000000, flow: 'sure', proof: 'id', why: 'the ID search returned it too; by its name alone: the name "The Matrix" is not in it' },
    ] },
    { step: 'search', source: 'Ninja', ok: true, title: 'The Matrix', dev: true, way: 'name:main', asked: ['name'], count: 2, kept: 2, flow_sure: 2, flow_maybe: 0, results: [
      { release: BOTH, size: 4000000000, flow: 'sure', why: 'the name and year fit' },
      { release: NAME_ONLY, size: 4000000000, flow: 'sure', why: 'the name and year fit' },
    ] },
    // What the name filter dropped: which name's query brought it is not known, so it goes on a plain `name` line.
    { step: 'search', source: 'Ninja', ok: true, title: 'The Matrix', dev: true, way: 'name', asked: ['name'], count: 1, kept: 0, flow_sure: 0, flow_maybe: 0, results: [
      { release: WRONG, flow: 'dropped', why: 'the name "The Matrix" is not followed by a year (1999 wanted)' },
    ] },
  ]);
  assert.doesNotMatch(logs.split('\n').filter(l => l.includes('"step":"search"')).join('\n'), /SECRETKEY123|127\.0\.0\.1|apikey/i);
});

test('with the dev switch on, a line whenever the strict rule alone would have left nothing', async () => {
  configData.devDiagnostics = true;
  const joker = 'Joker 1080p WEB-DL DD5.1 H264 (2019) NL Subs'; // the shared table's obscure real release: loose only
  const url = await listen(fakeIndexer('Ninja', [], {}, [joker], []));
  configData.indexers = [{ name: 'Ninja', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q'] } }];
  const joke: SearchContext = { type: 'movie', imdbId: 'tt7286456', title: 'Joker', year: '2019', isAnime: false };
  const lines = searchLines(await captureLogs(() => kaijuSearch(joke, listRuleOf(joke))));
  assert.deepEqual(lines.filter(l => l.strict_alone).map(({ t, ms, ...rest }) => rest), [
    { step: 'search', ok: true, title: 'Joker', dev: true, strict_alone: 'nothing', kept: 1, sure: 0, maybe: 1 },
  ]);

  const url2 = await listen(fakeIndexer('Ninja', ['imdbid'], { imdbid: [BOTH] }, [], []));
  configData.indexers = [{ name: 'Ninja', url: url2, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];
  const sure = searchLines(await captureLogs(() => kaijuSearch(matrix, listRuleOf(matrix))));
  assert.deepEqual(sure.filter(l => l.strict_alone), [], 'a sure Source: strict alone leaves it');
});

// An indexer's ID search and its name search can hand out a different download link for the same release, and write its
// date differently (RFC-822, ISO-8601): it is still one Source.
test('one release an indexer hands out under two links and two date formats, by ID and by name, is listed once', () => {
  const release = { title: BOTH, size: 4000000000, indexerName: 'NinjaCentral', category: 'Movies', attributes: {} };
  const merged = mergeFound([
    { ...release, link: 'http://idx.invalid/1/download?apikey=x&link=AAA&file=a', pubDate: 'Mon, 01 Jan 2024 00:00:00 +0000', foundBy: ['id:imdb'] as FoundBy[] },
    { ...release, link: 'http://idx.invalid/1/download?apikey=x&link=BBB&file=a', pubDate: '2024-01-01T00:00:00Z', foundBy: ['name:main'] as FoundBy[] },
    { ...release, title: NAME_ONLY, link: 'http://idx.invalid/1/download?apikey=x&link=CCC&file=b', pubDate: '2024-01-01T00:00:00Z', foundBy: ['name:main'] as FoundBy[] },
  ]);
  assert.deepEqual(merged.map(r => [r.title, r.foundBy]), [[BOTH, ['id:imdb', 'name:main']], [NAME_ONLY, ['name:main']]]);
});
