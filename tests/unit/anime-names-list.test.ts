// The anime names list: Manami's stopped on 2026-07-04, and cedya77/anime-offline-database continues it. The app
// asks for the continued list, takes its names, says in its log which release it holds and from when, and keeps using
// the saved copy, one saved as only its entries too, when the download fails. The list is the captured one
// (tests/fixtures/anime-lists/), with one entry added that no other list has; the config folder is a temporary one.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/anime-names-list.test.ts
import { after, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';

/** Every file put in place by a rename (replaceFile), so a test sees that the saved copy is not written again. */
const written: string[] = [];
const redirected = redirectConfigDir('ck-anime-names-', { onRename: (_from, to) => { written.push(path.basename(to)); } });
const { resolveTitle } = await import('../../src/addon/titleResolver.ts');
const { initAnimeDatabase, getDatabaseStatus, getManamiByMalId } = await import('../../src/anime/animeDatabase.ts');

const RELEASES = 'https://api.github.com/repos/cedya77/anime-offline-database/releases/latest';
const fixture = (name: string) => fs.readFileSync(new URL(`../fixtures/anime-lists/${name}`, import.meta.url), 'utf8');
const release = JSON.parse(fixture('manami-releases-latest.json')).body;
const ONLY_HERE = { sources: ['https://myanimelist.net/anime/99999901'], title: 'Only In The Continued List', synonyms: ['Another Name Of It'], type: 'TV', episodes: 12, animeSeason: { season: 'FALL', year: 2026 } };
const captured = JSON.parse(fixture('manami-anime-offline-database-minified.json'));
const published = JSON.stringify({ ...captured, data: [...captured.data, ONLY_HERE] });
const saved = path.join(redirected.tmpDir, 'anime-db', 'manami.json');

/** Load the lists: GitHub answers for the names list as `answer` says, every other download fails. */
async function load(answer: (url: string) => unknown): Promise<{ asked: string[]; log: string }> {
  const asked: string[] = [];
  const get = mock.method(axios, 'get', async (url: string) => {
    asked.push(url);
    const data = answer(url);
    if (data === undefined) throw new Error('offline stub');
    return { data };
  });
  try {
    return { log: await captureLogs(() => initAnimeDatabase()), asked };
  } finally { get.mock.restore(); }
}
const online = (url: string) => (url === RELEASES ? release : url.endsWith('/anime-offline-database-minified.json') ? published : undefined);

after(() => redirected.restore());

test('the continued list is asked for, its names are taken, and the log says which release it is', async () => {
  const { asked, log } = await load(online);
  assert.ok(asked.includes(RELEASES), `asked: ${asked.join(', ')}`);
  assert.ok(!asked.some(url => url.includes('manami-project')), 'the stopped list is not asked for');
  assert.equal(getManamiByMalId(99999901)?.title, 'Only In The Continued List');
  assert.deepEqual(getManamiByMalId(99999901)?.synonyms, ['Another Name Of It']);
  assert.match(log, new RegExp(`Anime names list: release ${release.tag_name} of ${captured.lastUpdate}`));
});

test('no answer from GitHub: the saved copy is used, and the log still says which release it is', async () => {
  await load(online);
  const { log } = await load(() => undefined);
  assert.equal(getManamiByMalId(99999901)?.title, 'Only In The Continued List');
  assert.equal(getDatabaseStatus().sources.manami, true);
  assert.match(log, new RegExp(`Anime names list: release ${release.tag_name} of ${captured.lastUpdate}`));
});

test('the release is known but its download fails: the saved copy is used', async () => {
  await load(online);
  const { log } = await load(url => (url === RELEASES ? release : undefined));
  assert.equal(getManamiByMalId(99999901)?.title, 'Only In The Continued List');
  assert.match(log, new RegExp(`Anime names list: release ${release.tag_name} of ${captured.lastUpdate}`));
});

test('an older saved copy, only its entries, is still read', async () => {
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, JSON.stringify([ONLY_HERE]));
  const { log } = await load(() => undefined);
  assert.equal(getManamiByMalId(99999901)?.title, 'Only In The Continued List');
  assert.match(log, /Anime names list: an unknown release of an unknown date/);
});

for (const [what, body] of [['no list', '{"lastUpdate":"2026-12-20"}'], ['an empty list', '{"lastUpdate":"2026-12-20","data":[]}']]) {
  test(`a download that holds ${what}: the saved copy is used and left alone`, async () => {
    await load(online);
    written.length = 0;
    const { log } = await load(url => (url === RELEASES ? release : body));
    assert.equal(getManamiByMalId(99999901)?.title, 'Only In The Continued List');
    assert.match(log, new RegExp(`Anime names list: release ${release.tag_name} of ${captured.lastUpdate}`));
    assert.ok(!written.includes('manami.json'), `written: ${written.join(', ')}`);
  });
}

test('a saved copy that holds no list is no list, and the log does not call it one', async () => {
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, '{"lastUpdate":"2026-12-13"}');
  const { log } = await load(() => undefined);
  assert.equal(getDatabaseStatus().sources.manami, false);
  assert.doesNotMatch(log, /Anime names list: release/);
});

test("a title's Other names hold the names only the continued list has", async () => {
  const fribb = JSON.stringify([{ type: 'TV', mal_id: 99999901, kitsu_id: 99999901, imdb_id: ['tt99999901'] }]);
  await load(url => (url.includes('Fribb/anime-lists') ? fribb : online(url)));
  let names: { name: string; from?: string }[] = [];
  const get = mock.method(axios, 'get', async (url: string) => {
    if (url.includes('cinemeta')) return { data: { meta: { id: 'tt99999901', name: 'Its Main Name', genres: ['Animation'], videos: [] } } };
    throw new Error('offline stub');
  });
  const post = mock.method(axios, 'post', async () => { throw new Error('offline stub'); });
  try {
    await captureLogs(async () => { names = (await resolveTitle('series', 'tt99999901', 1, 1)).otherNames.list; });
  } finally { get.mock.restore(); post.mock.restore(); }
  assert.ok(names.some(n => n.name === 'Another Name Of It' && n.from === 'manami'), JSON.stringify(names));
});
