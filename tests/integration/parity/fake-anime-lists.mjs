// The offline anime lists Codename: Kaiju downloads from GitHub (src/anime/animeDatabase.ts: Fribb, Kitsu-IMDB, Anitrakt
// films and TV, Anime-Lists, and the anime names list, "manami", through its latest GitHub release), served from files on loopback for the
// integration world. tests/fixtures/anime-lists/ holds the real lists downloaded on 2026-12-01
// (the anime names list on 2026-12-30), trimmed to the 10 anime proof titles' entries, its latest-release reply, and GitHub's not-found answers, which
// the fake gives for any other file. The release's minified download is served directly (GitHub redirects it to its
// asset host first).
// `rewrite(url)` sends a GitHub URL (raw.githubusercontent.com, api.github.com, github.com) to the fake, keeping
// the host in the path; the world's axios hook uses it.
// tests/unit/fake-anime-lists-shape.test.ts holds the fake to the captured replies.
// `added`: synthetic anime a suite adds to the lists, as no captured one is of their kind ({ kitsu, title, tvdb?, season?,
// imdb?, anidb?, offset? }, `season` its TVDB season): each stands in Fribb's list and Manami's, in their layout, with no
// IMDb ID unless given; one with an AniDB ID stands in the Anime-Lists too, `offset` its episode offset in that season.
// None is in the Kitsu-IMDB list, so none has a Kitsu title.
// Contract: { url, rewrite(url), asked[] (each download's GitHub URL) }.
import fs from 'node:fs';
import path from 'node:path';

const FRIBB = 'raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';
const FILES = {
  [FRIBB]: 'fribb-anime-list-full.json',
  'raw.githubusercontent.com/TheBeastLT/stremio-kitsu-anime/master/static/data/imdb_mapping.json': 'kitsu-imdb-mapping.json',
  'raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/movies_ex.json': 'anitrakt-movies_ex.json',
  'raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/tv_ex.json': 'anitrakt-tv_ex.json',
  'raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list-master.xml': 'anime-lists-anime-list-master.xml',
};
const ANIME_LISTS = 'raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list-master.xml';
const MANAMI_RELEASE = 'api.github.com/repos/cedya77/anime-offline-database/releases/latest';
const HOSTS = /^https:\/\/(raw\.githubusercontent\.com|api\.github\.com|github\.com)\//;

const fribbEntry = a => ({ type: 'TV', kitsu_id: a.kitsu, ...(a.anidb ? { anidb_id: a.anidb } : {}), ...(a.imdb ? { imdb_id: [a.imdb] } : {}), ...(a.tvdb ? { tvdb_id: a.tvdb } : {}), ...(a.season !== undefined ? { season: { tvdb: a.season } } : {}) });
const manamiEntry = a => ({
  sources: [...(a.anidb ? [`https://anidb.net/anime/${a.anidb}`] : []), `https://kitsu.app/anime/${a.kitsu}`], title: a.title, type: 'TV', episodes: 12, status: 'FINISHED',
  animeSeason: { season: 'SUMMER', year: 2026 }, picture: '', thumbnail: '', synonyms: [], studios: [], producers: [], relatedAnime: [], tags: [],
});
const animeListsEntry = a => `  <anime anidbid="${a.anidb}" tvdbid="${a.tvdb}" defaulttvdbseason="${a.season}" episodeoffset="${a.offset ?? ''}" tmdbtv="" tmdbseason="" tmdboffset="" tmdbid="" imdbid="">\n    <name>${a.title}</name>\n  </anime>\n`;

/** `dir`: the fixtures folder (tests/fixtures/anime-lists/, or its copy next to the scenarios). */
export async function createFakeAnimeLists(listen, dir, added = []) {
  const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
  const release = JSON.parse(read('manami-releases-latest.json'));
  const rawNotFound = JSON.parse(read('github-raw-not-found.json'));
  const apiNotFound = JSON.parse(read('github-api-not-found.json'));
  const manami = release.body.assets.find(a => a.name === 'anime-offline-database-minified.json').browser_download_url;
  const manamiAt = manami.replace(HOSTS, '$1/');
  const files = { ...FILES, [manamiAt]: 'manami-anime-offline-database-minified.json' };
  /** A list as downloaded, the suite's added anime at its end. */
  const listOf = at => {
    if (at === ANIME_LISTS) return read(files[at]).replace('</anime-list>', () => `${added.filter(a => a.anidb).map(animeListsEntry).join('')}</anime-list>`);
    if (added.length === 0 || (at !== FRIBB && at !== manamiAt)) return read(files[at]);
    const list = JSON.parse(read(files[at]));
    if (at === FRIBB) list.push(...added.map(fribbEntry)); else list.data.push(...added.map(manamiEntry));
    return JSON.stringify(list);
  };
  const asked = [];
  const url = await listen((req, res) => {
    const at = new URL(req.url, 'http://127.0.0.1').pathname.slice(1);
    asked.push(`https://${at}`);
    if (files[at]) {
      res.writeHead(200, { 'Content-Type': at.startsWith('github.com/') ? 'application/octet-stream' : 'text/plain; charset=utf-8' });
      return res.end(listOf(at));
    }
    if (at === MANAMI_RELEASE) {
      res.writeHead(release.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(release.body));
    }
    if (at.startsWith('api.github.com/')) {
      res.writeHead(apiNotFound.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(apiNotFound.body));
    }
    res.writeHead(rawNotFound.status, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(rawNotFound.body);
  });
  return { url, asked, rewrite: u => u.replace(HOSTS, `${url}/$1/`) };
}
