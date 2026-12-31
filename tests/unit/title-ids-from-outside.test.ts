// A stream list request accepts only `movie` or `series` with a whole, exact title id (`tt`, `tmdb:`, `tvdb:`, or an
// anime prefix): up to 15 digits for a title number and up to 5 for a season or episode. `series` accepts none, one or
// two numbers after any prefix; `movie` accepts `tt`, `tmdb:` and `tvdb:` alone, and anime prefixes as under `series`.
// Anything else returns an empty list, asks no lookup service or indexer, and writes none of its raw text to the log.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/title-ids-from-outside.test.ts
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';

const redirected = redirectConfigDir('ck-title-ids-');
const { configData } = await import('../../src/config/index.ts');
const { initAnimeDatabase } = await import('../../src/anime/animeDatabase.ts');
const { addonManifest, clearSearchCache, streamsFor } = await import('../../src/addon/index.ts');
const { mountPlayerLinks } = await import('../../src/addon/stremioRoutes.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { answerRouteErrors } = await import('../../src/routeErrors.ts');
const { bindDetailedLog, cleanLog } = await import('../../src/utils/appLog.ts');

const KEY = '11111111-2222-4333-8444-555555555555';
const INDEXER_HOST = 'indexer.synthetic.invalid';
const GB = 1_000_000_000;

const animeFixture = (name: string) => fs.readFileSync(new URL(`../fixtures/anime-lists/${name}`, import.meta.url), 'utf8');
const ANIME_LISTS: [RegExp, () => unknown][] = [
  [/Fribb\/anime-lists/, () => animeFixture('fribb-anime-list-full.json')],
  [/imdb_mapping\.json/, () => animeFixture('kitsu-imdb-mapping.json')],
  [/tv_ex\.json/, () => animeFixture('anitrakt-tv_ex.json')],
  [/movies_ex\.json/, () => animeFixture('anitrakt-movies_ex.json')],
  [/anime-list-master\.xml/, () => animeFixture('anime-lists-anime-list-master.xml')],
  [/api\.github\.com/, () => JSON.parse(animeFixture('manami-releases-latest.json')).body],
  [/minified\.json/, () => animeFixture('manami-anime-offline-database-minified.json')],
];

const asked: string[] = [];
let server: http.Server;
let port = 0;

function rss(items: { title: string; link: string }[]): string {
  const body = items.map(i =>
    `<item><title>${i.title}</title><guid>${i.link}</guid><link>${i.link}</link>`
    + `<pubDate>Mon, 01 Jan 2026 00:00:00 +0000</pubDate><newznab:attr name="size" value="${4 * GB}"/></item>`).join('');
  return `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/newznab/"><channel><newznab:response offset="0" total="${items.length}"/>${body}</channel></rss>`;
}

/** Synthetic replies for the lookup services and indexer so valid requests run end-to-end without leaving loopback. */
function replyFor(url: string, params?: Record<string, unknown>): { status: number; data: unknown } {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v !== undefined && !u.searchParams.has(k)) u.searchParams.set(k, String(v));
  }
  const { host, pathname } = u;

  if (host === INDEXER_HOST) {
    const tmdbid = u.searchParams.get('tmdbid');
    const imdbid = u.searchParams.get('imdbid');
    const q = u.searchParams.get('q') ?? '';
    if (tmdbid === '970001' || q.includes('Harbor Lantern')) {
      return { status: 200, data: rss([{ title: 'Harbor.Lantern.2026.1080p.BluRay.x264-OWN', link: `http://${INDEXER_HOST}/1.nzb` }]) };
    }
    if (imdbid === '9300101' || q.includes('Cinder Trail')) {
      return { status: 200, data: rss([{ title: 'Cinder.Trail.2026.1080p.BluRay.x264-OWN', link: `http://${INDEXER_HOST}/2.nzb` }]) };
    }
    return { status: 200, data: rss([]) };
  }

  if (host === 'api.themoviedb.org') {
    if (pathname === '/3/movie/970001/external_ids') return { status: 200, data: { imdb_id: null } };
    if (pathname === '/3/movie/970001') {
      return { status: 200, data: { id: 970001, title: 'Harbor Lantern', release_date: '2026-05-01', runtime: 100, release_dates: { results: [] }, alternative_titles: { titles: [] } } };
    }
    if (pathname === '/3/movie/970002/external_ids') return { status: 200, data: { imdb_id: 'tt9300101' } };
    if (pathname === '/3/movie/999999999999999/external_ids') return { status: 404, data: { status_code: 34 } };
    if (pathname === '/3/tv/970010/external_ids') return { status: 200, data: { imdb_id: 'tt9300102', tvdb_id: 854014 } };
    if (pathname === '/3/tv/970011/external_ids') return { status: 200, data: { imdb_id: 'tt9300102', tvdb_id: 854014 } };
    if (pathname === '/3/find/tt9300101') return { status: 200, data: { movie_results: [{ id: 970002, title: 'Cinder Trail', release_date: '2026-04-01' }], tv_results: [] } };
    if (pathname === '/3/find/tt9300102') return { status: 200, data: { movie_results: [], tv_results: [{ id: 970010, name: 'Timber Creek', first_air_date: '2026-01-01' }] } };
    if (pathname === '/3/movie/970002') return { status: 200, data: { id: 970002, title: 'Cinder Trail', release_date: '2026-04-01', runtime: 105, release_dates: { results: [] }, alternative_titles: { titles: [] } } };
    return { status: 200, data: { movie_results: [], tv_results: [], results: [] } };
  }

  if (host === 'api4.thetvdb.com') {
    if (pathname === '/v4/login') return { status: 200, data: { data: { token: 'synthetic-token' } } };
    if (pathname === '/v4/movies/854015/extended') return { status: 200, data: { data: { id: 854015, name: 'Copper Ridge', year: '2026', runtime: 95 } } };
    if (pathname === '/v4/series/854014/extended') return { status: 200, data: { data: { id: 854014, name: 'Timber Creek', year: '2026' } } };
    if (pathname === '/v4/search/remoteid/tt9300102') return { status: 200, data: { data: [{ series: { id: 854014, name: 'Timber Creek', year: '2026' } }] } };
    if (pathname === '/v4/series/854014/episodes/default') {
      return {
        status: 200,
        data: {
          data: {
            episodes: [
              { id: 1, seasonNumber: 0, number: 1, name: 'Winter Eve', aired: '2026-12-25', runtime: 40 },
              { id: 2, seasonNumber: 1, number: 1, name: 'Opening', aired: '2026-01-01', runtime: 45 },
              { id: 3, seasonNumber: 1, number: 2, name: 'Second Step', aired: '2026-01-08', runtime: 45 },
            ],
          },
          links: { next: null },
        },
      };
    }
    if (pathname === '/v4/search') return { status: 200, data: { data: [] } };
    return { status: 200, data: { data: {} } };
  }

  if (host === 'v3-cinemeta.strem.io') {
    if (pathname === '/meta/movie/tt9300101.json') return { status: 200, data: { meta: { id: 'tt9300101', name: 'Cinder Trail', year: '2026', releaseInfo: '2026' } } };
    if (pathname === '/meta/series/tt9300102.json') return { status: 200, data: { meta: { id: 'tt9300102', name: 'Timber Creek', year: '2026', videos: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] } } };
    return { status: 200, data: { meta: {} } };
  }

  return { status: 404, data: {} };
}

const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = cfg.url ?? '';
  const animeHit = ANIME_LISTS.find(([re]) => re.test(url));
  if (animeHit) {
    cfg.adapter = async () => ({ data: animeHit[1](), status: 200, statusText: 'OK', headers: {}, config: cfg });
    return cfg;
  }
  const u = new URL(url);
  for (const [k, v] of Object.entries((cfg.params ?? {}) as Record<string, unknown>)) {
    if (v !== undefined && !u.searchParams.has(k)) u.searchParams.set(k, String(v));
  }
  asked.push(u.toString());
  cfg.adapter = async () => {
    const res = replyFor(url, cfg.params as Record<string, unknown> | undefined);
    if (res.status >= 400) {
      throw new AxiosError(`HTTP ${res.status}`, 'ERR_BAD_REQUEST', cfg, undefined, {
        status: res.status, statusText: 'Error', headers: {}, config: cfg, data: res.data,
      });
    }
    return { data: res.data, status: res.status, statusText: 'OK', headers: {}, config: cfg };
  };
  return cfg;
});

const saved = { ...configData };

before(async () => {
  Object.assign(configData, {
    searchConfig: { tmdbApiKey: 'synthetic-tmdb-key', tvdbApiKey: 'synthetic-tvdb-key' },
    indexers: [{
      name: 'Synthetic Indexer',
      url: `http://${INDEXER_HOST}/api`,
      apiKey: 'synthetic-indexer-key',
      enabled: true,
      caps: { version: 2, movieSearchParams: ['q', 'imdbid', 'tmdbid'], tvSearchParams: ['q', 'imdbid', 'tvdbid', 'tmdbid'] },
    }],
  });
  await captureLogs(() => initAnimeDatabase());

  const app = express();
  mountPlayerLinks(app, {
    meta: {
      manifest: addonManifest,
      resolveBaseUrl: () => `http://127.0.0.1:${port}`,
      getContext: () => requestContext.getStore(),
      profileNameOf: () => undefined,
    },
    addon: {
      manifest: () => addonManifest,
      streams: streamsFor,
    },
    playRoutes: express.Router({ mergeParams: true }),
    validateManifestKey: (req, res, next) => {
      if (req.params.manifestKey !== KEY) { res.status(404).json({ error: 'Not found' }); return; }
      next();
    },
    rememberPlayerAddressOf: (_req, _res, next) => { next(); },
    contextMiddleware: (pathPrefix) => (req, _res, next) => {
      requestContext.run({ manifestKey: req.params.manifestKey, baseUrl: `http://127.0.0.1:${port}`, pathPrefix }, () => next());
    },
  });
  answerRouteErrors(app);

  server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

beforeEach(() => {
  asked.length = 0;
  clearSearchCache();
});

after(async () => {
  axios.interceptors.request.eject(interceptor);
  Object.assign(configData, saved);
  await new Promise(resolve => server.close(resolve));
  redirected.restore();
});

/** Send one GET request over loopback to the real stream route and capture all log output, including deferred step lines. */
async function requestStream(routeTail: string): Promise<{ status: number; json: { streams?: unknown[] }; logs: string }> {
  let status = 0;
  let text = '';
  const logs = await captureLogs(async () => {
    await new Promise<void>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: `/stremio/${KEY}/stream/${routeTail}.json`, agent: false }, res => {
        status = res.statusCode ?? 0;
        res.setEncoding('utf8');
        res.on('data', d => { text += d; });
        res.on('end', resolve);
      }).on('error', reject);
    });
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  return { status, json: JSON.parse(text), logs };
}

test('episode 0 and anime forms accepted by players reach the search through the real route', async () => {
  for (const routeTail of [
    'series/tt9300102:1:0',
    'series/tmdb:970011:1:0',
    'series/mal:50602:1:5',
    'movie/kitsu:44390:1',
  ]) {
    asked.length = 0;
    const res = await requestStream(routeTail);
    assert.equal(res.status, 200, routeTail);
    assert.ok(asked.some(u => u.includes(`http://${INDEXER_HOST}/api`)), `indexer asked for ${routeTail}; saw ${JSON.stringify(asked)}`);
  }

  // An anime id without an episode under series resolves its title (series searches without season/episode stop before querying indexers).
  asked.length = 0;
  const noEp = await requestStream('series/kitsu:45619');
  assert.equal(noEp.status, 200);
  assert.ok(asked.some(u => u.includes('tt13706018')), `title lookup asked for series/kitsu:45619; saw ${JSON.stringify(asked)}`);
});

test('unaccepted tmdb: requests return an empty list, ask no service or indexer, and write no raw text or extra log lines', async () => {
  const cases: [string, string[]][] = [
    ['movie/tmdb:970001%2F..%2F..%2Fmarker', ['marker']],
    ['movie/tmdb:970001-trailing', ['trailing']],
    ['movie/tmdb:1000000000000000', ['1000000000000000']],
    ['movie/tmdb:9007199254740992', ['9007199254740992']],
    ['movie/tmdb:9007199254740993', ['9007199254740993']],
    ['movie/tmdb:1000000000000000000000', ['1000000000000000000000']],
    ['movie/tmdb:0', ['tmdb:0']],
    ['movie/tmdb:-5', ['-5']],
    ['movie/tmdb:0970001', ['0970001']],
    ['movie/tmdb:unlisted-text', ['unlisted-text']],
    ['movie/tmdb:', ['tmdb:']],
    ['movie/tmdb:MarkerLine%0A%5BKAIJU-STEP%5D%20%7B%22step%22%3A%22played%22%2C%22ms%22%3A0%7D', ['MarkerLine', '[KAIJU-STEP]', '"played"']],
    ['movie/tmdb:MarkerCR%0D%5BKAIJU-STEP%5D%20%7B%22step%22%3A%22played%22%2C%22ms%22%3A0%7D', ['MarkerCR', '[KAIJU-STEP]', '"played"']],
    ['movie/tmdb:970001:0:1', ['970001:0:1']],
    ['movie/tmdb:970001:1:2', ['970001:1:2']],
    ['movie/tmdb:970001:1', ['970001:1']],
    ['series/tmdb:970010:abc:def', ['abc', 'def']],
    ['series/tmdb:970010:-1:1', ['-1']],
    ['series/tmdb:970010:1:2:3', ['1:2:3']],
    ['series/tmdb:970010:1:100000', ['100000']],
    ['series/tmdb:970010:100000:1', ['100000']],
    ['series/tmdb:970010:1:2%2Fextra', ['extra']],
    ['other/tmdb:970001', ['other', '970001']],
    ['movie%0A%5BKAIJU-STEP%5D%20%7B%22step%22%3A%22played%22%7D/tmdb:970001', ['[KAIJU-STEP]', '"played"']],
  ];

  for (const [routeTail, forbidden] of cases) {
    asked.length = 0;
    const res = await requestStream(routeTail);
    assert.equal(res.status, 200, routeTail);
    assert.deepEqual(res.json, { streams: [] }, routeTail);
    assert.deepEqual(asked, [], `no service or indexer asked for ${routeTail}`);
    assert.equal(res.logs, '', `no log output for ${routeTail}: ${JSON.stringify(res.logs)}`);
    for (const detailed of [false, true]) {
      bindDetailedLog(() => detailed);
      const cleaned = cleanLog(res.logs);
      for (const marker of forbidden) {
        assert.ok(!cleaned.includes(marker), `${routeTail} (detailed=${detailed}) kept ${marker} out of logs`);
      }
    }
  }
});

test('unaccepted tvdb:, tt, and anime requests return an empty list, ask nothing, and write no raw text to logs', async () => {
  const cases: [string, string[]][] = [
    ['movie/tvdb:854015%2F..%2F..%2Fmarker', ['marker']],
    ['movie/tvdb:9007199254740993', ['9007199254740993']],
    ['movie/tvdb:MarkerTvdb%0A%5BKAIJU-STEP%5D%20%7B%22step%22%3A%22played%22%2C%22ms%22%3A0%7D', ['MarkerTvdb', '[KAIJU-STEP]']],
    ['movie/tvdb:854015:0:1', ['854015:0:1']],
    ['series/tvdb:854014:abc:def', ['abc']],
    ['series/tvdb:854014:1:2:3', ['1:2:3']],
    ['other/tvdb:854015', ['other']],
    ['movie/tt9300101%2F..%2F..%2Fmarker', ['marker']],
    ['movie/tt1000000000000000', ['1000000000000000']],
    ['movie/MarkerPlain%0A%5BKAIJU-STEP%5D%20%7B%22step%22%3A%22played%22%2C%22ms%22%3A0%7D', ['MarkerPlain', '[KAIJU-STEP]']],
    ['movie/tt9300101:1:1', ['9300101:1:1']],
    ['series/tt9300102:abc:def', ['abc']],
    ['series/tt9300102:1:2:3', ['1:2:3']],
    ['movie/kitsu:45619%2F..%2F..%2Fmarker', ['marker']],
    ['series/kitsu:MarkerAnime%0A%5BKAIJU-STEP%5D%20%7B%22step%22%3A%22played%22%2C%22ms%22%3A0%7D', ['MarkerAnime', '[KAIJU-STEP]']],
    ['series/kitsu:45619:abc', ['abc']],
    ['series/kitsu:45619:1:2:3', ['1:2:3']],
    ['series/mal:9007199254740993:1', ['9007199254740993']],
  ];

  for (const [routeTail, forbidden] of cases) {
    asked.length = 0;
    const res = await requestStream(routeTail);
    assert.equal(res.status, 200, routeTail);
    assert.deepEqual(res.json, { streams: [] }, routeTail);
    assert.deepEqual(asked, [], `no service or indexer asked for ${routeTail}`);
    assert.equal(res.logs, '', `no log output for ${routeTail}: ${JSON.stringify(res.logs)}`);
    for (const marker of forbidden) {
      assert.ok(!res.logs.includes(marker), `${routeTail} kept ${marker} out of logs`);
    }
  }
});

test('accepted movie and series requests with tmdb:, tvdb:, and tt ids work through the route as before', async () => {
  // TMDB movie without an IMDb id
  const tmdbFilm = await requestStream('movie/tmdb:970001');
  assert.equal(tmdbFilm.status, 200);
  assert.ok((tmdbFilm.json.streams?.length ?? 0) > 0, 'tmdb movie without IMDb id returns streams');
  assert.ok(asked.some(u => u.includes('/3/movie/970001/external_ids')));
  assert.ok(asked.some(u => u.includes('tmdbid=970001')));

  // TMDB movie with an IMDb id
  asked.length = 0;
  const tmdbWithImdb = await requestStream('movie/tmdb:970002');
  assert.equal(tmdbWithImdb.status, 200);
  assert.ok((tmdbWithImdb.json.streams?.length ?? 0) > 0, 'tmdb movie with IMDb id returns streams');
  assert.ok(asked.some(u => u.includes('/3/movie/970002/external_ids')));
  assert.ok(asked.some(u => u.includes('imdbid=9300101')));

  // TMDB series regular episode and season-0 special (URL-encoded colons)
  asked.length = 0;
  const tmdbEp = await requestStream('series/tmdb:970010:1:2');
  assert.equal(tmdbEp.status, 200);
  assert.ok(asked.some(u => u.includes('/3/tv/970010/external_ids')));
  assert.ok(asked.some(u => u.includes(`http://${INDEXER_HOST}/api`)));

  asked.length = 0;
  const tmdbSpecial = await requestStream('series/tmdb%3A970010%3A0%3A1');
  assert.equal(tmdbSpecial.status, 200);
  assert.ok(asked.some(u => u.includes(`http://${INDEXER_HOST}/api`)));

  // 15-digit title number (largest 15-digit integer, exact in JS) is accepted
  asked.length = 0;
  const maxFifteen = await requestStream('movie/tmdb:999999999999999');
  assert.equal(maxFifteen.status, 200);
  assert.ok(asked.some(u => u.includes('/3/movie/999999999999999/external_ids')));

  // TVDB movie and special episode
  asked.length = 0;
  const tvdbMovie = await requestStream('movie/tvdb:854015');
  assert.equal(tvdbMovie.status, 200);
  assert.ok(asked.some(u => u.includes('/v4/movies/854015/extended')));

  asked.length = 0;
  const tvdbSpecial = await requestStream('series/tvdb:854014:0:1');
  assert.equal(tvdbSpecial.status, 200);
  assert.ok(asked.some(u => u.includes('/v4/series/854014/extended')));

  // Standard IMDb movie and episode
  asked.length = 0;
  const imdbMovie = await requestStream('movie/tt9300101');
  assert.equal(imdbMovie.status, 200);
  assert.ok((imdbMovie.json.streams?.length ?? 0) > 0);

  asked.length = 0;
  clearSearchCache(); // the tmdb: episode above is the same one: its answers are kept
  const imdbEp = await requestStream('series/tt9300102:1:2');
  assert.equal(imdbEp.status, 200);
  assert.ok(asked.some(u => u.includes(`http://${INDEXER_HOST}/api`)));
});
