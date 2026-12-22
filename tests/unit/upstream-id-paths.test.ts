// A title's id and type come from a Player's request: in the Title lookup's and the name lookup's addresses (Cinemeta,
// TMDB and TVDB) each is one path segment, encoded, so a slash, a dot-dot, a `?` or a `#` in it stays inside that
// segment, and a plain id (`tt1234567`, TVDB's `eng`) is sent as it is, never encoded twice. Nothing is sent: axios is
// faked, every address it was asked for is kept, and the config folder is a temporary one.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/upstream-id-paths.test.ts
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';

const redirected = redirectConfigDir('ck-upstream-ids-');
const { configData } = await import('../../src/config/index.ts');
const { resolveTitle } = await import('../../src/addon/titleResolver.ts');
const ids = await import('../../src/idResolver.ts');
const { serviceNameLookup } = await import('../../src/lookups/nameLookup.ts');

const asked: string[] = [];
const saved = { searchConfig: configData.searchConfig };
const keys = (on: boolean) => {
  configData.searchConfig = { ...saved.searchConfig, tmdbApiKey: on ? 'synthetic-tmdb-key' : '', tvdbApiKey: on ? 'synthetic-tvdb-key' : '' };
};

/** The services' answers, by path, in their layouts: enough for every lookup to go on to its next address. The plain
 *  id's title has ids of its own (the lookups keep what they found by those ids). */
function answer(url: string): unknown {
  const { host, pathname } = new URL(url);
  const id = pathname.split('/').at(-1) ?? '';
  const plain = pathname.includes('tt1234567');
  if (host === 'api.themoviedb.org') {
    if (pathname.startsWith('/3/find/')) {
      return { movie_results: [{ id: plain ? 603 : 604, title: 'Film', release_date: '1999-03-31' }], tv_results: [{ id: plain ? 1399 : 1400, name: 'Show', first_air_date: '2011-04-17' }] };
    }
    if (/^\/3\/movie\/60[34]$/.test(pathname)) return { id: 603, title: 'Film', runtime: 136 };
    if (pathname.endsWith('/external_ids')) return { imdb_id: 'tt1234567', tvdb_id: 121361 };
    if (pathname.startsWith('/3/search/')) return { results: [{ id: 603, title: 'Film', release_date: '1999-03-31' }] };
    return { runtime: 55, results: [] };
  }
  if (host === 'api4.thetvdb.com') {
    if (pathname.startsWith('/v4/search/remoteid/')) {
      const rec = { id: plain ? 121361 : 777, name: 'Serie', originalLanguage: 'spa', nameTranslations: ['eng'], year: '2011' };
      return { data: [{ series: rec, movie: rec }] };
    }
    if (pathname.endsWith('/translations/eng')) return { data: { name: 'Show' } };
    if (pathname.endsWith('/extended')) return { data: { id: 121361, name: 'Show', year: '2011' } };
    if (pathname.endsWith('/episodes/default')) return { data: { series: { id: 121361 }, episodes: [{ seasonNumber: 1, number: 1 }, { seasonNumber: 1, number: 2 }] }, links: { next: null } };
    if (pathname === '/v4/search') return { data: [] };
    return { data: {} };
  }
  if (pathname.startsWith('/catalog/')) return { metas: [] };
  return { meta: { name: 'Film', id } };
}

before(() => {
  mock.method(axios, 'get', async (url: string) => { asked.push(url); return { status: 200, data: answer(url) }; });
  mock.method(axios, 'post', async () => ({ status: 200, data: { data: { token: 'synthetic-token' } } }));
});
beforeEach(() => { asked.length = 0; keys(true); });
after(() => {
  Object.assign(configData, saved);
  redirected.restore();
});

const pathsAt = (host: string) => asked.filter((u) => new URL(u).host === host).map((u) => u.slice(`https://${host}`.length));
const lookUp = (imdbId: string, kind: 'movie' | 'series') =>
  serviceNameLookup({ waitMs: 1000, capMs: 1000 }).lookUp({ name: 'Oddname', kind, asked: { imdbId, names: [] } });

test('a strange id and type are each one encoded path segment in every address', async () => {
  const id = 'tt1/../../x?y=1#z';
  const type = 'series/../catalog';
  const enc = encodeURIComponent(id);
  await captureLogs(async () => {
    await resolveTitle(type, id, 1, 1);
    await resolveTitle('movie', id);
    await resolveTitle('series', id, 1, 1); // TVDB is asked for a show only
    await lookUp(id, 'movie');
    keys(false); // Cinemeta is the name lookup's service only without a key
    await lookUp(id, 'series');
  });
  const cinemeta = pathsAt('v3-cinemeta.strem.io');
  for (const p of [`/meta/${encodeURIComponent(type)}/${enc}.json`, `/meta/movie/${enc}.json`, `/meta/series/${enc}.json`]) {
    assert.ok(cinemeta.includes(p), `${p} in:\n${asked.join('\n')}`);
  }
  assert.ok(pathsAt('api.themoviedb.org').includes(`/3/find/${enc}`), asked.join('\n'));
  assert.ok(pathsAt('api4.thetvdb.com').includes(`/v4/search/remoteid/${enc}`), asked.join('\n'));
  for (const url of asked) {
    assert.ok(!url.includes(id) && !url.includes('/../'), `the id is never a raw path in ${url}`);
  }
});

test('a plain id reaches every Title lookup and name lookup address as it is, encoded once', async () => {
  const imdb = 'tt1234567';
  await captureLogs(async () => {
    await ids.resolveTitleFromTmdb(imdb, 'series'); // the show's TMDB id is kept, for the next two
    await ids.resolveEpisodeRuntimeFromTmdb(imdb, 1, 2);
    await ids.resolveTvAlternativeTitlesFromTmdb(imdb);
    await ids.resolveRuntimeFromTmdb(imdb);
    await ids.resolveTmdbExternalIds(603, 'movie');
    await ids.resolveTmdbExternalIds(1399, 'series');
    await ids.resolveTitleFromTvdb(imdb, 'series');
    await ids.resolveEpisodeCountFromTvdb(imdb, 1, 2);
    await ids.fetchTvdbRecordById(121361, 'series');
    await lookUp('tt7654321', 'movie');
    keys(false);
    await lookUp('tt7654321', 'series');
  });
  const want: Record<string, string[]> = {
    'api.themoviedb.org': ['/3/find/tt1234567', '/3/movie/603', '/3/movie/603/external_ids', '/3/tv/1399/external_ids',
      '/3/tv/1399/season/1/episode/2', '/3/tv/1399/alternative_titles', '/3/find/tt7654321', '/3/movie/604'],
    'api4.thetvdb.com': ['/v4/search/remoteid/tt1234567', '/v4/series/121361/translations/eng', '/v4/series/121361/episodes/default',
      '/v4/series/121361/extended', '/v4/search/remoteid/tt7654321', '/v4/movies/777/extended'],
    'v3-cinemeta.strem.io': ['/meta/series/tt7654321.json'],
  };
  for (const [host, paths] of Object.entries(want)) {
    const seen = pathsAt(host).map((p) => p.split('?')[0]);
    for (const p of paths) assert.ok(seen.includes(p), `${host}${p} in:\n${asked.join('\n')}`);
  }
  for (const url of asked) assert.ok(!new URL(url).pathname.includes('%'), `nothing encoded twice, or at all, in ${url}`);
});
