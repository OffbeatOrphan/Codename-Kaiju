// An anime title's TMDB ids from the offline anime databases: a film's id (Fribb, Anitrakt's film entry, Anime-Lists
// `tmdbid`) is kept apart from the show's TV id (Anime-Lists `tmdbtv`, Anitrakt's TV entry), since an episode is asked
// by TMDB only with the TV id (searchOrchestrator's idsOfTitle). The databases' downloads are faked; nothing is written.
// Run: npm run test:unit
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import axios from 'axios';
import { initAnimeDatabase } from '../../src/anime/animeDatabase.ts';
import { parseAnimeId, resolveAnimeId } from '../../src/anime/animeIdResolver.ts';
import { captureLogs } from './capture-logs.ts';

const FRIBB = [
  { anidb_id: 69, mal_id: 21, themoviedb_id: 12345, type: 'TV' },
  { mal_id: 300 },
  // Fribb's old layout: one IMDb id as a string, TVDB's id as thetvdb_id.
  { kitsu_id: 7442, imdb_id: 'tt2560140', thetvdb_id: 267440, type: 'TV' },
];
const ANITRAKT_TV = [{ myanimelist: { title: 'Shown on Trakt', id: 300 }, trakt: { title: 'x', id: 1, slug: 'x', type: 'shows' },
  release_year: 2001, externals: { tmdb: 555 } }];
const ANIME_LISTS = `<?xml version="1.0"?><anime-list>
  <anime anidbid="69" tvdbid="81797" defaulttvdbseason="1" tmdbid="12345" tmdbtv="37854"><name>One Piece</name></anime>
</anime-list>`;

const replies: [RegExp, unknown][] = [
  [/Fribb\/anime-lists/, JSON.stringify(FRIBB)],
  [/tv_ex\.json/, JSON.stringify(ANITRAKT_TV)],
  [/movies_ex\.json/, '[]'],
  [/imdb_mapping\.json/, '[]'],
  [/anime-list-master\.xml/, ANIME_LISTS],
  [/api\.github\.com/, { assets: [] }],
];

before(async () => {
  mock.method(axios, 'get', async (url: string) => {
    const hit = replies.find(([re]) => re.test(url));
    if (!hit) throw new Error(`not faked: ${url}`);
    return { data: hit[1] };
  });
  // The databases' disk cache (config/anime-db) is neither read nor written.
  const exists = fs.existsSync, write = fs.writeFileSync, mkdir = fs.mkdirSync;
  const cache = (p: fs.PathLike | fs.PathOrFileDescriptor) => String(p).includes('anime-db');
  mock.method(fs, 'existsSync', (p: fs.PathLike) => (cache(p) ? false : exists(p)));
  mock.method(fs, 'mkdirSync', (p: fs.PathLike, ...rest: unknown[]) => (cache(p) ? undefined : (mkdir as (...a: unknown[]) => unknown)(p, ...rest)));
  mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => (cache(p) ? undefined : (write as (...a: unknown[]) => unknown)(p, ...rest)));
  await captureLogs(() => initAnimeDatabase());
});
after(() => mock.restoreAll());

const resolve = (id: string) => resolveAnimeId(parseAnimeId(id)!);

test("Anime-Lists' tmdbtv is the show's TV id; Fribb's and Anime-Lists' tmdbid stay the film id, never used for an episode", async () => {
  const ids = await (async () => { let r; await captureLogs(async () => { r = resolve('anidb:69:6'); }); return r!; })();
  assert.equal(ids.tmdbId, '12345');
  assert.equal(ids.tmdbTvId, '37854');
});

test("Anitrakt's TV entry gives the show's TV id, not a film id", async () => {
  let ids: ReturnType<typeof resolveAnimeId> = null;
  await captureLogs(async () => { ids = resolve('mal:300:1'); });
  assert.equal(ids!.tmdbTvId, '555');
  assert.equal(ids!.tmdbId, undefined);
});

test("Fribb's old layout is still read: an entry's IMDb id as one string, TVDB's as thetvdb_id", async () => {
  let ids: ReturnType<typeof resolveAnimeId> = null;
  await captureLogs(async () => { ids = resolve('kitsu:7442:3'); });
  assert.equal(ids!.imdbId, 'tt2560140');
  assert.equal(ids!.tvdbId, '267440');
});
