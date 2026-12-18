// The `title_request` step lines, dev switch only: every request to a place the title lookup asks (TMDB, TVDB,
// AniList, and Cinemeta, which title-lookup.mjs covers) writes one line naming the place and what it was asked for, a
// failed one too. Each is made through the function that makes it in the app; the replies are synthetic, no larger than it needs.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { configData } from '../../src/config/index.ts';
import { anilistSeason } from '../../src/anime/anilist.ts';
import * as ids from '../../src/idResolver.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';
import { captureLogs } from './capture-logs.ts';

const REPLIES: [RegExp, unknown][] = [
  [/tmdb.*\/find\/tt1$/, { tv_results: [{ id: 11, name: 'Show' }], movie_results: [] }],
  [/tmdb.*\/find\/tt2$/, { tv_results: [], movie_results: [{ id: 12, title: 'Film' }] }],
  [/\/external_ids$/, { imdb_id: 'tt1', tvdb_id: 21 }],
  [/\/movie\/12$/, { runtime: 100 }],
  [/\/season\/1\/episode\/1$/, { runtime: 45 }],
  [/\/tv\/11\/alternative_titles$/, { results: [] }],
  [/\/login$/, { data: { token: 'SECRET-TOKEN' } }],
  [/\/v4\/search$/, { data: [] }],
  [/\/remoteid\/tt1$/, { data: [{ series: { id: 21, name: '表示', originalLanguage: 'jpn', nameTranslations: ['eng'] } }] }],
  [/\/translations\/eng$/, { data: { name: 'Show' } }],
  [/\/series\/21\/extended$/, { data: { id: 21, name: 'Show', originalLanguage: 'eng' } }],
  [/\/episodes\/default\?page=0$/, { data: { episodes: [{ seasonNumber: 1, number: 1 }] }, links: { next: 'https://api4.thetvdb.com/v4/series/21/episodes/default?page=1' } }],
  [/\/episodes\/default\?page=1$/, { data: { episodes: [{ seasonNumber: 1, number: 2 }] }, links: { next: null } }],
];
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = (cfg.url ?? '').replace('api.themoviedb.org', 'tmdb');
  const reply = REPLIES.find(([at]) => at.test(url));
  cfg.adapter = async () => {
    if (!reply) throw new AxiosError(`refused ${cfg.url}`, 'ECONNREFUSED', cfg);
    return { data: reply[1], status: 200, statusText: 'OK', headers: {}, config: cfg };
  };
  return cfg;
});
const saved = { search: configData.searchConfig, dev: configData.devDiagnostics };
configData.searchConfig = { tmdbApiKey: 'SECRET-TMDB', tvdbApiKey: 'SECRET-TVDB' };
after(() => {
  axios.interceptors.request.eject(interceptor);
  configData.searchConfig = saved.search;
  configData.devDiagnostics = saved.dev;
});

/** The `title_request` lines `fn` writes, as [place, ask, page, ok]. */
async function requests(fn: () => Promise<unknown>) {
  const logs = await captureLogs(fn);
  const lines = logs.split('\n').map(parseStepLine).filter(s => s?.step === 'title_request');
  assert.doesNotMatch(JSON.stringify(lines), /SECRET|https?:/, 'no key, token or address');
  return lines.map(s => [s!.place, s!.ask, s!.page, s!.ok]);
}

test('each request to a title place writes what it asked for, and a failed one says so', async () => {
  configData.devDiagnostics = true;
  const asked = async (fn: () => Promise<unknown>, ...lines: unknown[]) => assert.deepEqual(await requests(fn), lines);
  await asked(() => ids.resolveTmdbExternalIds(11, 'series'), ['TMDB', 'other IDs', undefined, true]);
  await asked(() => ids.resolveTitleFromTmdb('tt1', 'series'), ['TMDB', 'title', undefined, true]);
  await asked(() => ids.resolveTvAlternativeTitlesFromTmdb('tt1'), ['TMDB', 'other names', undefined, true]);
  await asked(() => ids.resolveEpisodeRuntimeFromTmdb('tt1', 1, 1), ['TMDB', 'episode length', undefined, true]);
  await asked(() => ids.resolveRuntimeFromTmdb('tt2'), ['TMDB', 'title', undefined, true], ['TMDB', 'film', undefined, true]);
  await asked(() => ids.resolveTitleFromTvdb('tt1', 'series'), ['TVDB', 'login', undefined, true], ['TVDB', 'title', undefined, true], ['TVDB', 'translation', undefined, true]);
  await asked(() => ids.fetchTvdbRecordById(21, 'series'), ['TVDB', 'title', undefined, true]);
  await asked(() => ids.resolveEpisodeCountFromTvdbId(21, 1, 1), ['TVDB', 'episodes', 1, true], ['TVDB', 'episodes', 2, true]);
  await asked(() => ids.detectRemake('Show'), ['TVDB', 'remakes', undefined, true]);
  // Refused here, so nothing is kept in its store on disk.
  await asked(() => assert.rejects(anilistSeason('tt1', '表示', '2026', 'TV', 0)), ['AniList', 'season', undefined, false]);
});

test('with the dev switch off no line is written', async () => {
  configData.devDiagnostics = false;
  assert.deepEqual(await requests(() => ids.detectRemake('Another Show')), []);
});
