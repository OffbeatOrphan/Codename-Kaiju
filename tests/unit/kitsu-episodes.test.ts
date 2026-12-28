// The episode a Kitsu entry's own number is in its TVDB season: the entry starts at `fromEpisode`, and one whose
// episodes do not follow each other (specials) names each in `imdbEpisodes`. Read from the captured offline lists
// (tests/fixtures/anime-lists/), and through the stream list, by what its search asks an indexer. Every other place is
// refused; the config folder is a temporary one.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/kitsu-episodes.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';

const redirected = redirectConfigDir('ck-kitsu-episodes-');
const { configData } = await import('../../src/config/index.ts');
const { initAnimeDatabase } = await import('../../src/anime/animeDatabase.ts');
const { parseAnimeId, resolveAnimeId } = await import('../../src/anime/animeIdResolver.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');

const list = (name: string) => fs.readFileSync(new URL(`../fixtures/anime-lists/${name}`, import.meta.url), 'utf8');
const MANAMI = 'anime-offline-database-minified.json';
const LISTS: [RegExp, () => unknown][] = [
  [/Fribb\/anime-lists/, () => list('fribb-anime-list-full.json')],
  [/imdb_mapping\.json/, () => list('kitsu-imdb-mapping.json')],
  [/tv_ex\.json/, () => list('anitrakt-tv_ex.json')],
  [/movies_ex\.json/, () => list('anitrakt-movies_ex.json')],
  [/anime-list-master\.xml/, () => list('anime-lists-anime-list-master.xml')],
  [/api\.github\.com/, () => JSON.parse(list('manami-releases-latest.json')).body],
  [/minified\.json/, () => list(`manami-${MANAMI}`)],
];

// An indexer with nothing to offer that keeps every query it was asked.
const queries: string[] = [];
const indexer = http.createServer((req, res) => {
  queries.push(new URL(req.url ?? '/', 'http://indexer').searchParams.get('q') ?? '');
  res.writeHead(200, { 'Content-Type': 'text/xml' });
  res.end('<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="0"/></channel></rss>');
});
await new Promise<void>(done => indexer.listen(0, '127.0.0.1', done));
const at = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;

const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = cfg.url ?? '';
  if (url.startsWith(at)) return cfg;
  const hit = LISTS.find(([re]) => re.test(url));
  cfg.adapter = async () => {
    if (!hit) throw new AxiosError(`no stand-in for ${url}`, 'ECONNREFUSED', cfg);
    return { data: hit[1](), status: 200, statusText: 'OK', headers: {}, config: cfg };
  };
  return cfg;
});

const saved = { ...configData };
before(async () => {
  Object.assign(configData, { searchConfig: {}, indexers: [{ name: 'I', url: `${at}/api`, apiKey: 'k', enabled: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] } }] });
  await captureLogs(() => initAnimeDatabase());
});
after(() => {
  axios.interceptors.request.eject(interceptor);
  Object.assign(configData, saved);
  indexer.closeAllConnections();
  indexer.close();
  redirected.restore();
});

/** The season and episode an anime ID is, as `S01E25`. */
async function episodeOf(id: string): Promise<string> {
  let ids: ReturnType<typeof resolveAnimeId> = null;
  await captureLogs(async () => { ids = resolveAnimeId(parseAnimeId(id)!); });
  const { season, episode } = ids! as { season?: number; episode?: number };
  const two = (n?: number) => (n === undefined ? '--' : String(n).padStart(2, '0'));
  return `S${two(season)}E${two(episode)}`;
}
const episodesOf = async (ids: Record<string, string>) =>
  assert.deepEqual(Object.fromEntries(await Promise.all(Object.keys(ids).map(async id => [id, await episodeOf(id)]))), ids);

test('an entry that starts mid-season counts on from its starting episode', () => episodesOf({
  // Spy x Family Part 2: 13 episodes from S01E13, asked by each of its IDs
  'kitsu:45619:1': 'S01E13', 'kitsu:45619:12': 'S01E24', 'kitsu:45619:13': 'S01E25',
  'mal:50602:13': 'S01E25', 'anilist:142838:13': 'S01E25', 'anidb:17061:13': 'S01E25',
  // Attack on Titan's season 4, part 2 (from episode 17), and its second finale (only the Kitsu list has it)
  'kitsu:44240:1': 'S04E17', 'kitsu:44240:12': 'S04E28', 'kitsu:47132:1': 'S04E30',
}));

test('an entry that starts at episode 1 keeps its number, one counted straight through too', () => episodesOf({
  'kitsu:45398:1': 'S01E01', 'kitsu:45398:12': 'S01E12', 'kitsu:46873:3': 'S02E03',
  'kitsu:12:1': 'S01E01', 'kitsu:12:1071': 'S01E1071', 'kitsu:10879:131': 'S01E131',
}));

test('an entry whose episodes do not follow each other takes each from its list', () => episodesOf({
  // Attack on Titan's specials: 2 to 6, then 8 to 11 (7 is another entry's)
  'kitsu:7889:1': 'S00E02', 'kitsu:7889:2': 'S00E03', 'kitsu:7889:5': 'S00E06', 'kitsu:7889:6': 'S00E08', 'kitsu:7889:9': 'S00E11',
  // Its OAD, which Anime-Lists numbers the same: 1-7, 2-12, 3-13
  'kitsu:7694:1': 'S00E07', 'kitsu:7694:2': 'S00E12', 'kitsu:7694:3': 'S00E13',
  // Past its list the entry says nothing, and no other list knows it
  'kitsu:7889:10': 'S--E10',
}));

test('an entry with no starting episode is numbered by the other lists', () => episodesOf({
  'kitsu:428:1': 'S00E01', // One Piece: Defeat the Pirate Ganzack
  'kitsu:44390:1': 'S00E11', // Demon Slayer's film, Anime-Lists' offset 10
}));

test('the stream list of a mid-season entry searches the right episode', async () => {
  clearSearchCache();
  queries.length = 0;
  await captureLogs(() => streamsFor('series', 'kitsu:45619:13'));
  assert.ok(queries.some(q => / S01E25$/.test(q)), JSON.stringify(queries));
  assert.ok(!queries.some(q => / S01E01$/.test(q)), JSON.stringify(queries));
});
