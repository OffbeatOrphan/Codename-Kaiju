// A film is not anime only because Japan is one of its countries:
// The Super Mario Bros. Movie (tt6718170: United States, Japan, France; Animation; TMDB original_language "en")
// must be searched as a film (no AniList query, no anime name searches), while a real anime unknown to the
// offline anime lists still counts as anime (via TMDB original_language "ja", or Cinemeta primary country "Japan"
// when TMDB has no key/answer).
// Run: npm run test:unit
import { test, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { configData } from '../../src/config/index.ts';
import { resolveTitle } from '../../src/addon/titleResolver.ts';
import { indexerSearch, type SearchContext } from '../../src/addon/searchOrchestrator.ts';
import { listRuleOf } from './list-rule-of.ts';
import { captureLogs } from './capture-logs.ts';

// Keep config/anime-db untouched (no disk read/write for AniList cache).
const origRead = fs.readFileSync, origWrite = fs.writeFileSync, origMkdir = fs.mkdirSync;
const isAnimeDb = (p: fs.PathOrFileDescriptor) => String(p).includes('anime-db');
mock.method(fs, 'readFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
  if (isAnimeDb(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return (origRead as (...a: unknown[]) => unknown)(p, ...rest);
});
mock.method(fs, 'mkdirSync', (p: fs.PathLike, ...rest: unknown[]) => (isAnimeDb(p) ? undefined : (origMkdir as (...a: unknown[]) => unknown)(p, ...rest)));
mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => (isAnimeDb(p) ? undefined : (origWrite as (...a: unknown[]) => unknown)(p, ...rest)));

interface FilmFixture {
  cinemeta?: { name: string; year: string; country: string; genres: string[] };
  tmdb?: { id: number; title: string; originalTitle: string; originalLanguage: string; year: string; genreIds: number[]; alternatives?: string[] };
}

const FIXTURES: Record<string, FilmFixture> = {
  // The Super Mario Bros. Movie: US/Japan/France co-production, English original language.
  tt6718170: {
    cinemeta: { name: 'The Super Mario Bros. Movie', year: '2023', country: 'United States, Japan, France', genres: ['Animation', 'Adventure', 'Comedy'] },
    tmdb: {
      id: 502356, title: 'The Super Mario Bros. Movie', originalTitle: 'The Super Mario Bros. Movie',
      originalLanguage: 'en', year: '2023', genreIds: [16, 12, 35],
      alternatives: ['Super Mario Movie', 'Super Mario Bros.', 'Super Mario Bros.: La pel·licula', 'Super Mario Bros. le film'],
    },
  },
  // Same metadata as Mario under a separate id for the no-TMDB-key backstop test (avoids idCache collision).
  tt9910111: {
    cinemeta: { name: 'The Super Mario Bros. Movie', year: '2023', country: 'United States, Japan, France', genres: ['Animation', 'Adventure', 'Comedy'] },
  },
  // English-language animated co-production where Cinemeta lists Japan first, but TMDB says original_language "en".
  tt9910112: {
    cinemeta: { name: 'English Co-Production Film', year: '2024', country: 'Japan, United States', genres: ['Animation', 'Action'] },
    tmdb: {
      id: 991012, title: 'English Co-Production Film', originalTitle: 'English Co-Production Film',
      originalLanguage: 'en', year: '2024', genreIds: [16, 28],
      alternatives: ['English Co-Prod Alt'],
    },
  },
  // Real anime film unknown to the offline anime lists (with TMDB).
  tt9910113: {
    cinemeta: { name: 'Unknown Seasonal Anime Film', year: '2025', country: 'Japan', genres: ['Animation', 'Fantasy'] },
    tmdb: {
      id: 991013, title: 'Unknown Seasonal Anime Film', originalTitle: 'Shiranai Anime Eiga',
      originalLanguage: 'ja', year: '2025', genreIds: [16, 14],
      alternatives: ['Shiranai Eiga'],
    },
  },
  // Real anime co-production unknown to lists where IMDb/Cinemeta lists another country first, but TMDB says "ja".
  tt9910114: {
    cinemeta: { name: 'Coproduced Japanese Anime Film', year: '2025', country: 'United States, Japan', genres: ['Animation', 'Drama'] },
    tmdb: {
      id: 991014, title: 'Coproduced Japanese Anime Film', originalTitle: 'Kyodo Seisaku Anime',
      originalLanguage: 'ja', year: '2025', genreIds: [16, 18],
    },
  },
  // Real anime film unknown to lists when Cinemeta is down, detected from TMDB alone (genre_ids 16 + original_language "ja").
  tt9910115: {
    tmdb: {
      id: 991015, title: 'Cinemeta Down Anime Film', originalTitle: 'Cinemeta Nashi Anime',
      originalLanguage: 'ja', year: '2025', genreIds: [16, 12],
    },
  },
  // Real anime unknown to lists without TMDB configured: Cinemeta primary country "Japan" (alone or first).
  tt9910116: {
    cinemeta: { name: 'No-TMDB Pure Anime Film', year: '2025', country: 'Japan', genres: ['Animation', 'Drama'] },
  },
  tt9910117: {
    cinemeta: { name: 'No-TMDB Coprod Anime Film', year: '2025', country: 'Japan, South Korea', genres: ['Animation', 'Action'] },
  },
  // Live-action Japanese film: must not count as anime.
  tt9910118: {
    cinemeta: { name: 'Japanese Live Action Film', year: '2025', country: 'Japan', genres: ['Drama', 'Thriller'] },
    tmdb: {
      id: 991018, title: 'Japanese Live Action Film', originalTitle: 'Nihon no Eiga',
      originalLanguage: 'ja', year: '2025', genreIds: [18, 53],
    },
  },
};

const anilistAsked: string[] = [];
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1') return cfg;
  if (url.host === 'v3-cinemeta.strem.io') {
    const id = url.pathname.replace(/^\/meta\/movie\/|\.json$/g, '');
    const cm = FIXTURES[id]?.cinemeta;
    cfg.adapter = async () => {
      if (!cm) throw new AxiosError(`404 ${id}`, 'ERR_BAD_REQUEST', cfg);
      return {
        data: { meta: { id, imdb_id: id, type: 'movie', name: cm.name, year: cm.year, releaseInfo: cm.year, country: cm.country, genres: cm.genres } },
        status: 200, statusText: 'OK', headers: {}, config: cfg,
      };
    };
    return cfg;
  }
  if (url.host === 'api.themoviedb.org') {
    const find = /^\/3\/find\/(tt\d+)$/.exec(url.pathname);
    if (find) {
      const tm = FIXTURES[find[1]]?.tmdb;
      cfg.adapter = async () => ({
        data: {
          movie_results: tm ? [{ id: tm.id, title: tm.title, original_title: tm.originalTitle, original_language: tm.originalLanguage, release_date: `${tm.year}-05-01`, genre_ids: tm.genreIds }] : [],
          tv_results: [],
        },
        status: 200, statusText: 'OK', headers: {}, config: cfg,
      });
      return cfg;
    }
    const detail = /^\/3\/movie\/(\d+)$/.exec(url.pathname);
    if (detail) {
      const entry = Object.entries(FIXTURES).find(([, f]) => f.tmdb?.id === Number(detail[1]));
      const tm = entry?.[1].tmdb;
      cfg.adapter = async () => ({
        data: tm ? {
          id: tm.id, imdb_id: entry![0], title: tm.title, original_title: tm.originalTitle, original_language: tm.originalLanguage,
          release_date: `${tm.year}-05-01`, runtime: 93, release_dates: { results: [] },
          alternative_titles: { titles: (tm.alternatives ?? []).map(title => ({ iso_3166_1: 'US', title, type: '' })) },
        } : {},
        status: tm ? 200 : 404, statusText: 'OK', headers: {}, config: cfg,
      });
      return cfg;
    }
  }
  if (url.host === 'graphql.anilist.co') {
    anilistAsked.push(String(cfg.data?.variables?.search ?? ''));
    cfg.adapter = async () => ({ data: { data: { Page: { media: [] } } }, status: 200, statusText: 'OK', headers: {}, config: cfg });
    return cfg;
  }
  cfg.adapter = async () => { throw new AxiosError(`unexpected external call: ${cfg.url}`, 'ECONNREFUSED', cfg); };
  return cfg;
});

const servers: http.Server[] = [];
async function startIndexer(asked: string[]): Promise<string> {
  const s = http.createServer((req, res) => {
    const p = new URL(req.url ?? '', 'http://x').searchParams;
    const t = p.get('t') ?? '';
    asked.push(`${t} ${[...p].filter(([k]) => k !== 'apikey' && k !== 't' && k !== 'extended').map(([k, v]) => `${k}=${v}`).sort().join('&')}`);
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="1"/><item><title>The.Super.Mario.Bros.Movie.2023.2160p.WEB-DL.H265-GRP</title><link>http://127.0.0.1/mario.nzb</link><size>10000000000</size><newznab:attr name="category" value="2000"/></item></channel></rss>`);
  });
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}/api`;
}

const saved = { indexers: configData.indexers, searchConfig: configData.searchConfig, devDiagnostics: configData.devDiagnostics };
beforeEach(() => {
  anilistAsked.length = 0;
  configData.searchConfig = { ...saved.searchConfig, tmdbApiKey: 'test-key' };
  configData.devDiagnostics = false;
});
after(() => {
  axios.interceptors.request.eject(interceptor);
  servers.forEach(s => s.close());
  Object.assign(configData, saved);
  mock.restoreAll();
});

async function resolve(imdbId: string) {
  let info: Awaited<ReturnType<typeof resolveTitle>> | undefined;
  await captureLogs(async () => { info = await resolveTitle('movie', imdbId); });
  return info!;
}

test('The Super Mario Bros. Movie (United States, Japan, France) is searched as a film, not anime', async () => {
  const info = await resolve('tt6718170');
  assert.equal(info.isAnime, false, 'not detected as anime');
  assert.equal(info.otherNames.atOnce, false, 'other names are not asked at once');
  assert.deepEqual(anilistAsked, [], 'AniList is not queried for a non-anime film');

  const asked: string[] = [];
  const url = await startIndexer(asked);
  configData.indexers = [{ name: 'TestIdx', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];
  const ctx: SearchContext = {
    type: 'movie', imdbId: 'tt6718170', title: info.title, year: info.year,
    country: info.country, isAnime: info.isAnime, otherNames: info.otherNames,
  };
  await captureLogs(async () => { await indexerSearch(ctx, listRuleOf(ctx)); });

  assert.deepEqual(asked, [
    'movie imdbid=6718170',
    'search cat=2000&q=The Super Mario Bros. Movie 2023',
  ], `only IMDb and main name searches, no anime name searches: ${asked.join(' | ')}`);
});

test('a film with Japan as a secondary country is not anime even without a TMDB key', async () => {
  configData.searchConfig = { ...saved.searchConfig, tmdbApiKey: undefined };
  const info = await resolve('tt9910111');
  assert.equal(info.isAnime, false);
  assert.equal(info.otherNames.atOnce, false);
});

test('an English-language animated film is not anime when TMDB says original_language "en", even if Japan is listed first', async () => {
  const info = await resolve('tt9910112');
  assert.equal(info.isAnime, false);
  assert.deepEqual(anilistAsked, []);
});

test('a real anime film unknown to the anime lists still counts as anime (with TMDB, co-production, or Cinemeta down)', async () => {
  const pure = await resolve('tt9910113');
  assert.equal(pure.isAnime, true, 'Japanese animated film counts as anime');
  assert.equal(pure.otherNames.atOnce, true);
  assert.deepEqual(anilistAsked, ['Shiranai Anime Eiga'], 'AniList is queried by TMDB original title');

  anilistAsked.length = 0;
  const coprod = await resolve('tt9910114');
  assert.equal(coprod.isAnime, true, 'Japanese-language anime co-production counts as anime even when Japan is not first in Cinemeta');
  assert.deepEqual(anilistAsked, ['Kyodo Seisaku Anime']);

  anilistAsked.length = 0;
  const noCinemeta = await resolve('tt9910115');
  assert.equal(noCinemeta.isAnime, true, 'Japanese animated film still counts as anime when Cinemeta is down');
  assert.deepEqual(anilistAsked, ['Cinemeta Nashi Anime']);
});

test('a real anime film unknown to the anime lists still counts as anime without a TMDB key', async () => {
  configData.searchConfig = { ...saved.searchConfig, tmdbApiKey: undefined };
  const pure = await resolve('tt9910116');
  assert.equal(pure.isAnime, true, 'Cinemeta country "Japan" + Animation counts as anime');

  const coprod = await resolve('tt9910117');
  assert.equal(coprod.isAnime, true, 'Cinemeta primary country "Japan, South Korea" + Animation counts as anime');
});

test('a live-action Japanese film does not count as anime', async () => {
  const info = await resolve('tt9910118');
  assert.equal(info.isAnime, false);
  assert.deepEqual(anilistAsked, []);
});
