// The fake offline anime lists must answer as GitHub does for them. tests/fixtures/anime-lists/ holds the real lists
// downloaded on 2026-12-01 (the anime names list on 2026-12-30), trimmed to the entries of the 10 anime proof titles
// (README there), the names list's latest-release
// reply and GitHub's not-found answers: each list is served as downloaded, and the release reply and the not-found
// answers keep the captured status and layout.
// Run: npm run test:unit
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeAnimeLists } from '../integration/parity/fake-anime-lists.mjs';
import { assertLayout, loopback } from './reply-layout.ts';

const dir = new URL('../fixtures/anime-lists/', import.meta.url).pathname;
const fixture = (name: string) => readFileSync(`${dir}${name}`, 'utf8');

const net = loopback();
test.after(() => net.closeAll());
const fake = await createFakeAnimeLists(net.listen, dir);

const LISTS: [string, string][] = [
  ['https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json', 'fribb-anime-list-full.json'],
  ['https://raw.githubusercontent.com/TheBeastLT/stremio-kitsu-anime/master/static/data/imdb_mapping.json', 'kitsu-imdb-mapping.json'],
  ['https://raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/movies_ex.json', 'anitrakt-movies_ex.json'],
  ['https://raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/tv_ex.json', 'anitrakt-tv_ex.json'],
  ['https://raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list-master.xml', 'anime-lists-anime-list-master.xml'],
];

for (const [real, file] of LISTS) {
  test(`${real}: served as downloaded, as GitHub serves a raw file`, async () => {
    const res = await fetch(fake.rewrite(real));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.ok((await res.text()) === fixture(file), `${file}: the fake serves the fixture unchanged`);
  });
}

test('the anime names list\'s latest release: the captured layout, and its minified download served', async () => {
  const captured = JSON.parse(fixture('manami-releases-latest.json'));
  const res = await fetch(fake.rewrite('https://api.github.com/repos/cedya77/anime-offline-database/releases/latest'));
  const body = (await res.json()) as { assets: { name: string; browser_download_url: string }[] };
  assert.equal(res.status, captured.status);
  assertLayout(body, captured.body);
  const asset = body.assets.find(a => a.name === 'anime-offline-database-minified.json');
  const download = await fetch(fake.rewrite(asset!.browser_download_url));
  assert.equal(download.status, 200);
  assert.ok((await download.text()) === fixture('manami-anime-offline-database-minified.json'));
});

test('a raw file GitHub does not have: its 404 text', async () => {
  const captured = JSON.parse(fixture('github-raw-not-found.json'));
  const res = await fetch(fake.rewrite('https://raw.githubusercontent.com/Fribb/anime-lists/master/no-such-file.json'));
  assert.equal(res.status, captured.status);
  assert.equal(await res.text(), captured.body);
});

test('a GitHub API path it does not have: its 404 JSON', async () => {
  const captured = JSON.parse(fixture('github-api-not-found.json'));
  const res = await fetch(fake.rewrite('https://api.github.com/repos/cedya77/anime-offline-database/releases/no-such'));
  assert.equal(res.status, captured.status);
  assertLayout(await res.json(), captured.body);
});

test('only the GitHub hosts are rewritten, and every download is recorded', async () => {
  assert.equal(fake.rewrite('https://api.themoviedb.org/3/find/tt1'), 'https://api.themoviedb.org/3/find/tt1');
  await fetch(fake.rewrite(LISTS[0][0]));
  assert.equal(fake.asked.at(-1), LISTS[0][0]);
});
