// Languages pipeline: audio & subtitle languages from Newznab indexers and the title's
// original language travel through search, cross-indexer release merging, deduplication, the list's
// rule/order, saved search cache hits, and restart persistence in regeneration groups — with zero
// extra requests to indexers or title services, and backward compatibility with pre-change data.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/languages-pipeline.test.ts
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { configData } from '../../src/config/index.ts';
import { parseNewznabXmlWithMeta } from '../../src/parsers/newznabClient.ts';
import { resolveNamedAnime, resolveTitle, type ResolvedTitleInfo } from '../../src/addon/titleResolver.ts';
import { kaijuSearch, type SearchContext } from '../../src/addon/searchOrchestrator.ts';
import { mergeFound } from '../../src/addon/kaijuSearch.ts';
import { deduplicateByIndexerContent, deduplicateByUrl } from '../../src/addon/dedup.ts';
import { listRuleForTitle, titleFactsOf, type TitleFacts } from '../../src/addon/listRule.ts';
import { applyUserFilters, sortResults } from '../../src/addon/resultProcessor.ts';
import { listRuleOf } from './list-rule-of.ts';
import type { BiomePicks } from '../../src/biome/picks.ts';
import { languageCode } from '../../src/biome/languageCode.ts';
import { mergeLanguageLists, normalizeOriginalLanguage } from '../../src/utils/languageCodes.ts';
import { rss, quiet, plainSettings, twoIndexers } from './fake-indexers.ts';

beforeEach(plainSettings);

const GB = 1_000_000_000;

function langItem(title: string, guid: string, size: number, extraAttrs: [string, string][] = []): string {
  const attrs = extraAttrs
    .map(([k, v]) => `<newznab:attr name="${k}" value="${v}"/>`)
    .join('');
  return `<item><title>${title}</title><guid>${guid}</guid><link>@@STANDIN@@/getnzb/${guid}.nzb</link>`
    + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>`
    + `<newznab:attr name="size" value="${size}"/>${attrs}</item>`;
}

async function wholeSearch(ctx: SearchContext) {
  const answer = await kaijuSearch(ctx, listRuleOf(ctx));
  return answer.late ? await answer.late : answer;
}

test('Newznab XML keeps every audio language and subtitle attribute (repeated and comma-separated, deduplicated)', async () => {
  const xml = rss([
    langItem('Lantern.Harbor.2024.2160p.REMUX.HEVC-SYNTH', 'lh-1', 42 * GB, [
      ['language', 'English'],
      ['language', 'Japanese'],
      ['language', 'english'],
      ['subs', 'English'],
      ['subs', 'French (FR), Spanish (Latin America)'],
      ['subs', ''],
      ['subs', 'english'],
    ]),
    langItem('Lantern.Harbor.2024.1080p.WEB-DL.H264-PLAIN', 'lh-2', 4 * GB),
  ]);

  const { results } = await parseNewznabXmlWithMeta(xml);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0].indexerLanguages, ['English', 'Japanese']);
  assert.deepEqual(results[0].indexerSubtitles, ['English', 'French (FR)', 'Spanish (Latin America)']);
  assert.equal(results[1].indexerLanguages, undefined);
  assert.equal(results[1].indexerSubtitles, undefined);
});

test('Newznab XML and mergeLanguageLists drop >64-char language tokens and cap lists at 32 entries without call-stack overflow', async () => {
  const flood = Array.from({ length: 160_000 }, (_, i) => `lang${i}`).join(',');
  const atLimit = 'a'.repeat(64);
  const overLimit = 'b'.repeat(65);
  const hugeToken = 'c'.repeat(5_000);
  const xml = rss([
    langItem('Lantern.Harbor.2024.2160p.REMUX.HEVC-FLOOD', 'lh-flood', 42 * GB, [
      ['language', flood],
      ['language', 'Japanese'],
      ['subs', `${overLimit}, English; ${hugeToken}, ${atLimit}, Spanish (Latin America)`],
    ]),
    langItem('Lantern.Harbor.2024.1080p.WEB-DL.H264-OVER', 'lh-over', 4 * GB, [
      ['language', overLimit],
      ['subs', hugeToken],
    ]),
  ]);

  const { results } = await parseNewznabXmlWithMeta(xml);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0].indexerLanguages, Array.from({ length: 32 }, (_, i) => `lang${i}`));
  assert.deepEqual(results[0].indexerSubtitles, ['English', atLimit, 'Spanish (Latin America)']);
  assert.equal(results[1].indexerLanguages, undefined);
  assert.equal(results[1].indexerSubtitles, undefined);

  const merged = mergeLanguageLists(
    [overLimit, `  ${atLimit}  `, 'English'],
    Array.from({ length: 50 }, (_, i) => `extra-${i}`),
  );
  assert.equal(merged?.length, 32);
  assert.equal(merged?.[0], atLimit);
  assert.equal(merged?.[1], 'English');
  assert.equal(merged?.[31], 'extra-29');
  assert.equal(mergeLanguageLists([overLimit, hugeToken, '   ']), undefined);
});

test('a release found on two indexers keeps the audio and subtitle languages either one sent', async () => {
  const ctx: SearchContext = { type: 'movie', imdbId: 'tt9954001', title: 'Lantern Harbor', year: '2024', isAnime: false };
  const releaseA = 'Lantern.Harbor.2024.2160p.REMUX.HEVC-SYNTH';
  const releaseB = 'Lantern.Harbor.2024.1080p.BluRay.x264-FICTION';

  await twoIndexers(
    rss([
      // Indexer 1 sends no languages for releaseA, and English audio + English subs for releaseB.
      langItem(releaseA, 'idx1-a', 40 * GB),
      langItem(releaseB, 'idx1-b', 12 * GB, [
        ['language', 'English'],
        ['subs', 'English'],
      ]),
    ]),
    rss([
      // Indexer 2 sends Japanese/English audio + English/French subs for releaseA,
      // and adds Japanese audio + Spanish (Latin America) subs for releaseB.
      langItem(releaseA, 'idx2-a', 40 * GB + 50_000_000, [
        ['language', 'Japanese'],
        ['language', 'English'],
        ['subs', 'English'],
        ['subs', 'French'],
      ]),
      langItem(releaseB, 'idx2-b', 12 * GB, [
        ['language', 'English'],
        ['language', 'Japanese'],
        ['subs', 'Spanish (Latin America)'],
      ]),
    ]),
  );

  const { indexer } = await quiet(() => wholeSearch(ctx));
  const mergedA = indexer.find(r => r.title === releaseA);
  const mergedB = indexer.find(r => r.title === releaseB);
  assert.ok(mergedA, 'releaseA merged across indexers');
  assert.equal(mergedA.sources.length, 2);
  assert.deepEqual(mergedA.indexerLanguages, ['Japanese', 'English']);
  assert.deepEqual(mergedA.indexerSubtitles, ['English', 'French']);

  assert.ok(mergedB, 'releaseB merged across indexers');
  assert.equal(mergedB.sources.length, 2);
  assert.deepEqual(mergedB.indexerLanguages, ['English', 'Japanese']);
  assert.deepEqual(mergedB.indexerSubtitles, ['English', 'Spanish (Latin America)']);
});

test('mergeFound, deduplicateByIndexerContent, and deduplicateByUrl preserve languages from either duplicate', () => {
  const base = {
    title: 'Copper.Tide.S02E05.1080p.WEB-DL.H264-FICTION',
    size: 2 * GB,
    pubDate: 'Mon, 01 Jan 2024 00:00:00 +0000',
    indexerName: 'AlphaIdx',
  };

  // mergeFound across two search ways on the same indexer
  const found = mergeFound([
    { ...base, link: 'http://127.0.0.1/id-1.nzb', foundBy: ['id:imdb' as const], indexerLanguages: ['English'] },
    { ...base, link: 'http://127.0.0.1/name-1.nzb', foundBy: ['name:main:season' as const], indexerLanguages: ['French'], indexerSubtitles: ['English', 'German'] },
  ]);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].indexerLanguages, ['English', 'French']);
  assert.deepEqual(found[0].indexerSubtitles, ['English', 'German']);

  // deduplicateByIndexerContent merges languages onto the kept entry
  const contentDeduped = deduplicateByIndexerContent([
    { ...base, link: 'http://127.0.0.1/a.nzb' },
    { ...base, link: 'http://127.0.0.1/b.nzb', indexerLanguages: ['Korean'], indexerSubtitles: ['English'] },
  ]);
  assert.equal(contentDeduped.length, 1);
  assert.deepEqual(contentDeduped[0].indexerLanguages, ['Korean']);
  assert.deepEqual(contentDeduped[0].indexerSubtitles, ['English']);

  // deduplicateByUrl merges languages onto the kept entry
  const urlDeduped = deduplicateByUrl([
    { ...base, link: 'http://127.0.0.1/same.nzb', indexerLanguages: ['Spanish'] },
    { ...base, link: 'http://127.0.0.1/same.nzb', indexerLanguages: ['English'], indexerSubtitles: ['French'] },
  ]);
  assert.equal(urlDeduped.length, 1);
  assert.deepEqual(urlDeduped[0].indexerLanguages, ['Spanish', 'English']);
  assert.deepEqual(urlDeduped[0].indexerSubtitles, ['French']);
});

// --------------------------------------------------------------------------- Title original language

const fixture = (rel: string) => JSON.parse(fs.readFileSync(new URL(`../fixtures/${rel}`, import.meta.url), 'utf8'));
const amelieTmdb: Record<string, [number, unknown]> = fixture('tmdb/movie-amelie.json');
const amelieCinemeta = fixture('cinemeta/movie-tt0211915.json');

const askedTitleUrls: string[] = [];
const titleInterceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return cfg;
  const params = new URLSearchParams(
    Object.entries(cfg.params ?? {})
      .filter(([k]) => k !== 'api_key')
      .map(([k, v]): [string, string] => [k, String(v)]),
  );
  const key = `${url.pathname.replace(/^\/3/, '')}${params.size ? `?${params}` : ''}`;
  askedTitleUrls.push(`${url.host}${key}`);

  const respond = (data: unknown, status = 200) => {
    cfg.adapter = async () => ({ data, status, statusText: status === 200 ? 'OK' : 'Error', headers: {}, config: cfg });
    return cfg;
  };

  if (url.host === 'v3-cinemeta.strem.io') {
    if (url.pathname === '/meta/movie/tt0211915.json') return respond(amelieCinemeta);
    const m = /^\/meta\/(movie|series)\/(tt\d+)\.json$/.exec(url.pathname);
    if (m) {
      const [, type, id] = m;
      return respond({
        meta: {
          id, imdb_id: id, type, name: `Synthetic ${id}`, year: '2024', releaseInfo: '2024', country: 'France',
          ...(type === 'series' ? { videos: [{ id: `${id}:1:1`, season: 1, episode: 1, number: 1, name: 'Pilot' }] } : {}),
        },
      });
    }
  }

  if (url.host === 'api.themoviedb.org') {
    // Films that differ in their original language alone
    for (const [n, original_language] of [[954016, 'tl'], [954017, 'es']] as const) {
      const film = { id: n, title: 'Paper Lagoon', original_title: 'Paper Lagoon', original_language, release_date: '2024-06-01', genre_ids: [18] };
      if (url.pathname === `/3/find/tt9${n}`) return respond({ movie_results: [film], tv_results: [] });
      if (url.pathname === `/3/movie/${n}`) return respond({ ...film, runtime: 100, release_dates: { results: [] }, alternative_titles: { titles: [] } });
    }
    if (amelieTmdb[key]) return respond(amelieTmdb[key][1], amelieTmdb[key][0]);
    if (url.pathname === '/3/find/tt9954010') {
      return respond({
        movie_results: [],
        tv_results: [{ id: 954010, name: 'Harbor Signal', original_name: 'Harbor Signal', original_language: 'ko', first_air_date: '2024-03-01', genre_ids: [18] }],
      });
    }
    if (url.pathname === '/3/tv/954010/alternative_titles') return respond({ results: [] });
    if (url.pathname === '/3/find/tt9954011') {
      return respond({
        movie_results: [{ id: 954011, title: 'Jade Lantern', original_title: 'Jade Lantern', original_language: 'cn', release_date: '2024-04-01', genre_ids: [18] }],
        tv_results: [],
      });
    }
    if (url.pathname === '/3/movie/954011') {
      return respond({ id: 954011, title: 'Jade Lantern', release_date: '2024-04-01', runtime: 110, release_dates: { results: [] }, alternative_titles: { titles: [] } });
    }
    if (url.pathname === '/3/find/tt9954012') {
      return respond({
        movie_results: [{ id: 954012, title: 'Silent Wave', original_title: 'Silent Wave', original_language: 'xx', release_date: '2024-05-01', genre_ids: [18] }],
        tv_results: [],
      });
    }
    if (url.pathname === '/3/movie/954012') {
      return respond({ id: 954012, title: 'Silent Wave', release_date: '2024-05-01', runtime: 95, release_dates: { results: [] }, alternative_titles: { titles: [] } });
    }
  }

  if (url.host === 'api4.thetvdb.com') {
    if (url.pathname === '/v4/login') return respond({ status: 'success', data: { token: 'fake-tvdb-token' } });
    if (url.pathname === '/v4/search/remoteid/tt9954013') {
      return respond({
        status: 'success',
        data: [{ series: { id: 854013, name: 'Dawn Express', year: '2024', originalLanguage: 'jpn', nameTranslations: ['eng'], aliases: [] } }],
      });
    }
    if (url.pathname === '/v4/series/854013/translations/eng') return respond({ status: 'success', data: { name: 'Dawn Express' } });
    if (url.pathname === '/v4/series/854013/episodes/default') {
      return respond({ status: 'success', data: { episodes: [{ seasonNumber: 1, number: 1, name: 'Departure', runtime: 45 }] } });
    }
    if (url.pathname === '/v4/series/854014/extended') {
      return respond({ status: 'success', data: { id: 854014, name: 'Solstice Drift', year: '2024', originalLanguage: 'spa', nameTranslations: ['eng'], aliases: [] } });
    }
    if (url.pathname === '/v4/series/854014/translations/eng') return respond({ status: 'success', data: { name: 'Solstice Drift' } });
    if (url.pathname === '/v4/series/854014/episodes/default') {
      return respond({ status: 'success', data: { episodes: [{ seasonNumber: 1, number: 1, name: 'Start', runtime: 50 }] } });
    }
    if (url.pathname === '/v4/movies/854015/extended') {
      return respond({ status: 'success', data: { id: 854015, name: 'Glass Orchard', year: '2024', originalLanguage: 'fra', nameTranslations: ['eng'], aliases: [], runtime: 105 } });
    }
    if (url.pathname === '/v4/movies/854015/translations/eng') return respond({ status: 'success', data: { name: 'Glass Orchard' } });
    if (url.pathname === '/v4/search') return respond({ status: 'success', data: [] });
  }

  cfg.adapter = async () => { throw new AxiosError(`refused unexpected URL: ${cfg.url}`, 'ECONNREFUSED', cfg); };
  return cfg;
});

after(() => { axios.interceptors.request.eject(titleInterceptor); });

test('resolveTitle surfaces originalLanguage for films and episodes from TMDB and TVDB with zero extra requests', async () => {
  // Film via real recorded TMDB fixture (Amelie -> 'fr'), plus cache hit check.
  askedTitleUrls.length = 0;
  configData.searchConfig = { tmdbApiKey: 'test-tmdb-key' };
  const film = await quiet(() => resolveTitle('movie', 'tt0211915'));
  assert.equal(film.originalLanguage, 'fr');
  const tmdbFilmCalls = askedTitleUrls.filter(u => u.startsWith('api.themoviedb.org/'));
  assert.equal(tmdbFilmCalls.filter(u => u.includes('/find/tt0211915')).length, 2, 'only existing title + runtime /find calls, no extra request');
  assert.equal(tmdbFilmCalls.filter(u => u.includes('/movie/194')).length, 1, 'only existing detail call');

  askedTitleUrls.length = 0;
  const filmCached = await quiet(() => resolveTitle('movie', 'tt0211915'));
  assert.equal(filmCached.originalLanguage, 'fr');
  assert.deepEqual(askedTitleUrls.filter(u => u.startsWith('api.themoviedb.org/')), [], 'cache hit makes zero TMDB requests');

  // TMDB Cantonese 'cn' normalizes to 'zh'.
  const cnFilm = await quiet(() => resolveTitle('movie', 'tt9954011'));
  assert.equal(cnFilm.originalLanguage, 'zh');

  // Episode via TMDB ('ko').
  const koEpisode = await quiet(() => resolveTitle('series', 'tt9954010', 1, 1));
  assert.equal(koEpisode.originalLanguage, 'ko');

  // Episode via TVDB alone (no TMDB key): TVDB ISO 639-2 'jpn' -> 'ja', preserved on cache hit.
  askedTitleUrls.length = 0;
  configData.searchConfig = { tvdbApiKey: 'test-tvdb-key' };
  const tvdbEpisode = await quiet(() => resolveTitle('series', 'tt9954013', 1, 1));
  assert.equal(tvdbEpisode.originalLanguage, 'ja');
  assert.equal(askedTitleUrls.filter(u => u.includes('/search/remoteid/tt9954013')).length, 2, 'only existing title + episodes remoteid calls');
  askedTitleUrls.length = 0;
  const tvdbEpisodeCached = await quiet(() => resolveTitle('series', 'tt9954013', 1, 1));
  assert.equal(tvdbEpisodeCached.originalLanguage, 'ja');
  assert.equal(askedTitleUrls.filter(u => u.includes('/search/remoteid/tt9954013')).length, 1, 'title lookup hits TVDB cache (only episodes lookup asks remoteid)');

  // Direct tvdb: prefix for episode ('spa' -> 'es') and movie ('fra' -> 'fr').
  const tvdbPrefixEp = await quiet(() => resolveTitle('series', 'tvdb:854014', 1, 1, 854014));
  assert.equal(tvdbPrefixEp.originalLanguage, 'es');
  const tvdbPrefixFilm = await quiet(() => resolveTitle('movie', 'tvdb:854015', undefined, undefined, 854015));
  assert.equal(tvdbPrefixFilm.originalLanguage, 'fr');

  // Absence of original language (Cinemeta-only or TMDB 'xx') is no error.
  configData.searchConfig = {};
  const noKeys = await quiet(() => resolveTitle('movie', 'tt9954014'));
  assert.equal(noKeys.originalLanguage, undefined);
  configData.searchConfig = { tmdbApiKey: 'test-tmdb-key' };
  const xxFilm = await quiet(() => resolveTitle('movie', 'tt9954012'));
  assert.equal(xxFilm.originalLanguage, undefined);
});

test('originalLanguage and indexer languages reach the list order for films, episodes, and pre-change saved searches', async () => {
  configData.searchConfig = { tmdbApiKey: 'test-tmdb-key' };

  // Film: resolveTitle -> titleFactsOf -> listRuleForTitle -> keeps + sortResults
  const filmInfo = await quiet(() => resolveTitle('movie', 'tt9954011'));
  const filmCtx: SearchContext = {
    type: 'movie', imdbId: 'tt9954011', title: filmInfo.title, year: filmInfo.year, isAnime: filmInfo.isAnime,
  };
  const filmFacts = titleFactsOf(filmInfo, filmCtx);
  assert.equal(filmFacts.originalLanguage, 'zh');

  const filmRule = listRuleForTitle({ manifestKey: 'k-test', type: 'movie', imdbId: 'tt9954011' }, filmFacts);
  const keptFilm = filmRule.rule.keeps([{
    title: 'Jade.Lantern.2024.2160p.WEB-DL.H265-SYNTH',
    link: 'http://127.0.0.1/jade.nzb',
    size: 12 * GB,
    pubDate: 'Mon, 01 Jan 2024 00:00:00 +0000',
    indexerName: 'AlphaIdx',
    indexerLanguages: ['Chinese', 'English'],
    indexerSubtitles: ['English'],
  }]);
  assert.equal(keptFilm.length, 1);
  assert.deepEqual(keptFilm[0].indexerLanguages, ['Chinese', 'English']);
  assert.deepEqual(keptFilm[0].indexerSubtitles, ['English']);

  // Episode: resolveTitle -> titleFactsOf carries originalLanguage ('ko')
  const epInfo = await quiet(() => resolveTitle('series', 'tt9954010', 1, 1));
  const epCtx: SearchContext = {
    type: 'series', imdbId: 'tt9954010', title: epInfo.title, year: epInfo.year, season: 1, episode: 1, isAnime: epInfo.isAnime,
  };
  const epFacts = titleFactsOf(epInfo, epCtx);
  assert.equal(epFacts.originalLanguage, 'ko');

  // applyUserFilters accepts originalLanguage (and undefined), and both it and sortResults keep release languages intact
  const filtered = applyUserFilters(keptFilm, [], { quiet: true, originalLanguage: 'zh' });
  assert.deepEqual(filtered[0].indexerLanguages, ['Chinese', 'English']);
  const sorted = sortResults(filtered);
  assert.deepEqual(sorted[0].indexerSubtitles, ['English']);

  // Pre-change saved search (no originalLanguage on facts, no indexerLanguages/indexerSubtitles on releases) opens cleanly
  const legacyFacts: TitleFacts = {
    flow: filmFacts.flow,
    year: '2024',
  };
  assert.equal(legacyFacts.originalLanguage, undefined);
  const legacyRule = listRuleForTitle({ manifestKey: 'k-test', type: 'movie', imdbId: 'tt9954011' }, legacyFacts);
  const keptLegacy = legacyRule.rule.keeps([{
    title: 'Jade.Lantern.2024.1080p.WEB-DL.H264-OLD',
    link: 'http://127.0.0.1/jade-old.nzb',
    size: 4 * GB,
    pubDate: 'Mon, 01 Jan 2024 00:00:00 +0000',
    indexerName: 'AlphaIdx',
  }]);
  assert.equal(keptLegacy.length, 1);
  assert.equal(keptLegacy[0].indexerLanguages, undefined);
  assert.equal(keptLegacy[0].indexerSubtitles, undefined);
});

// --------------------------------------------------------------------------- "Never a dub", from the title's lookup to the list

/** An English speaker who wants the original language and never a dub; the rest is any. */
const NO_DUBS: BiomePicks = {
  screenSharpness: '4k', screenColor: 'dv',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [], source: [], service: [], color: [], extras: [],
  maxGbPerHour: null, holdOn: 'sharpness',
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
};

/** Which of these the list keeps for a title as its lookup gave it: each by its tag in the name, or what its indexer says. */
function keptOf(info: ResolvedTitleInfo, type: 'movie' | 'series', said: { tag?: string; indexer?: string }[]): string[] {
  configData.filters = { ...configData.filters, picks: NO_DUBS } as typeof configData.filters;
  const asked = { type, imdbId: 'tt9954099', ...(type === 'series' ? { season: 1, episode: 1 } : {}) };
  const { rule } = listRuleForTitle({ manifestKey: 'k-test', ...asked }, titleFactsOf(info, { ...asked, title: info.title, year: info.year, isAnime: info.isAnime }));
  const when = type === 'series' ? 'S01E01' : info.year;
  const kept = rule.keeps(said.map(({ tag, indexer }, i) => ({
    title: [info.title.replaceAll(' ', '.'), when, ...(tag ? [tag] : []), '1080p.WEB-DL.H264-SYNTH'].join('.'),
    link: `http://127.0.0.1/kept-${i}.nzb`, size: (4 + i) * GB, pubDate: 'Mon, 01 Jan 2024 00:00:00 +0000', indexerName: 'AlphaIdx', said: tag ?? indexer,
    ...(indexer ? { indexerLanguages: [indexer] } : {}),
  })));
  return kept.map((r: { said?: string }) => r.said ?? '').sort();
}

test('a Filipino film keeps the copies whose indexer says Filipino, by whichever name or code', async () => {
  configData.searchConfig = { tmdbApiKey: 'test-tmdb-key' };
  const info = await quiet(() => resolveTitle('movie', 'tt9954016'));
  assert.deepEqual(keptOf(info, 'movie', ['Filipino', 'Tagalog', 'fil', 'tl', 'tgl', 'English', 'Korean'].map(indexer => ({ indexer }))),
    ['Filipino', 'Tagalog', 'fil', 'tgl', 'tl']);
});

test('a Spanish-language film keeps the copies in Latin American Spanish', async () => {
  configData.searchConfig = { tmdbApiKey: 'test-tmdb-key' };
  const info = await quiet(() => resolveTitle('movie', 'tt9954017'));
  assert.deepEqual(keptOf(info, 'movie', [{ tag: 'LATINO' }, { tag: 'SPANISH' }, { tag: 'FRENCH' }, { indexer: 'Spanish (Latin America)' }, { indexer: 'English' }]),
    ['LATINO', 'SPANISH', 'Spanish (Latin America)']);
});

test('an anime only the offline lists know is Japanese, so an English dub of it is one', async () => {
  const info = await quiet(() => resolveNamedAnime({ title: 'Lantern Drifters', year: '2024', season: 1, episode: 1 }));
  assert.equal(info.originalLanguage, 'ja');
  assert.deepEqual(keptOf(info, 'series', [{ tag: 'ENGLISH' }, { tag: 'GERMAN' }, { tag: 'JAPANESE' }, {}]), ['', 'JAPANESE']);
});

test('the title\'s side and the copy\'s side give a language one code', () => {
  const letters = [...'abcdefghijklmnopqrstuvwxyz'];
  const two = letters.flatMap(a => letters.map(b => a + b)), three = two.flatMap(a => letters.map(b => a + b));
  // As an indexer's words these three are places where Chinese is spoken; TMDB's own "cn" is Cantonese
  const places = ['hk', 'tw', 'cn'];
  const apart = [...two, ...three].filter(code => !places.includes(code) && normalizeOriginalLanguage(code) !== languageCode(code));
  assert.deepEqual(apart, []);
  assert.equal(normalizeOriginalLanguage('cn'), 'zh');
  for (const [code, want] of [['jpn', 'ja'], ['ger', 'de'], ['deu', 'de'], ['chi', 'zh'], ['zho', 'zh'], ['yue', 'zh'], ['nob', 'no'], ['nn', 'no'], ['iw', 'he'],
    ['pt-BR', 'pt'], ['es-419', 'es-419'], ['es-MX', 'es'], ['xx', undefined], ['und', undefined], ['zxx', undefined], ['mul', undefined], ['mis', undefined], ['', undefined], [undefined, undefined]] as const) {
    assert.equal(normalizeOriginalLanguage(code), want, String(code));
  }
});
