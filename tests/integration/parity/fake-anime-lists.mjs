// The offline anime lists Codename: Kaiju downloads from GitHub (src/anime/animeDatabase.ts: Fribb, Kitsu-IMDB, Anitrakt
// films and TV, Anime-Lists, and Manami through its latest GitHub release), served from files on loopback for the
// integration world. tests/fixtures/anime-lists/ holds the real lists downloaded on 2026-12-01,
// trimmed to the 10 anime proof titles' entries, Manami's latest-release reply, and GitHub's not-found answers, which
// the fake gives for any other file. The release's minified download is served directly (GitHub redirects it to its
// asset host first).
// `rewrite(url)` sends a GitHub URL (raw.githubusercontent.com, api.github.com, github.com) to the fake, keeping
// the host in the path; the world's axios hook uses it.
// tests/unit/fake-anime-lists-shape.test.ts holds the fake to the captured replies.
// Contract: { url, rewrite(url), asked[] (each download's GitHub URL) }.
import fs from 'node:fs';
import path from 'node:path';

const FILES = {
  'raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json': 'fribb-anime-list-full.json',
  'raw.githubusercontent.com/TheBeastLT/stremio-kitsu-anime/master/static/data/imdb_mapping.json': 'kitsu-imdb-mapping.json',
  'raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/movies_ex.json': 'anitrakt-movies_ex.json',
  'raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/tv_ex.json': 'anitrakt-tv_ex.json',
  'raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list-master.xml': 'anime-lists-anime-list-master.xml',
};
const MANAMI_RELEASE = 'api.github.com/repos/manami-project/anime-offline-database/releases/latest';
const HOSTS = /^https:\/\/(raw\.githubusercontent\.com|api\.github\.com|github\.com)\//;

/** `dir`: the fixtures folder (tests/fixtures/anime-lists/, or its copy next to the scenarios). */
export async function createFakeAnimeLists(listen, dir) {
  const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
  const release = JSON.parse(read('manami-releases-latest.json'));
  const rawNotFound = JSON.parse(read('github-raw-not-found.json'));
  const apiNotFound = JSON.parse(read('github-api-not-found.json'));
  const manami = release.body.assets.find(a => a.name === 'anime-offline-database-minified.json').browser_download_url;
  const files = { ...FILES, [manami.replace(HOSTS, '$1/')]: 'manami-anime-offline-database-minified.json' };
  const asked = [];
  const url = await listen((req, res) => {
    const at = new URL(req.url, 'http://127.0.0.1').pathname.slice(1);
    asked.push(`https://${at}`);
    if (files[at]) {
      res.writeHead(200, { 'Content-Type': at.startsWith('github.com/') ? 'application/octet-stream' : 'text/plain; charset=utf-8' });
      return res.end(read(files[at]));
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
