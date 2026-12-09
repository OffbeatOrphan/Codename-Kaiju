// The fake TMDB must answer as real TMDB (API v3) does. Fixtures in tests/fixtures/tmdb/ are replies captured from
// api.themoviedb.org on 2026-12-01 for the 15 proof titles (README there): each captured request is
// asked of the fake, and its status and layout must be the captured reply's. Values are compared only where the
// fake must hand on the title's own facts (the names a later search asks by).
// Run: npm run test:unit
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeTmdb, TMDB_KEY } from '../integration/parity/fake-tmdb.mjs';
import { assertLayout, loopback } from './reply-layout.ts';

type Captures = Record<string, [number, unknown]>;
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/tmdb/${name}`, import.meta.url), 'utf8'));
const captured: Captures = fixture('proof-titles.json');
const wrongKey: { status: number; body: unknown } = fixture('wrong-key.json');
const refusal = wrongKey.body;

const net = loopback();
test.after(() => net.closeAll());
const fake = await createFakeTmdb(net.listen, captured);

async function ask(path: string, key: string | null = TMDB_KEY) {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${fake.url}/3${path}${key === null ? '' : `${sep}api_key=${key}`}`);
  return { status: res.status, json: (await res.json()) as any };
}

for (const [path, [status, body]] of Object.entries(captured)) {
  test(`${path}: TMDB's status and layout`, async () => {
    const reply = await ask(path);
    assert.equal(reply.status, status, `${path}: TMDB's status`);
    assertLayout(reply.json, body);
  });
}

test('a request with a v4 read token (Bearer) is answered as with the v3 key', async () => {
  const res = await fetch(`${fake.url}/3/find/tt22248376?external_source=imdb_id`, { headers: { Authorization: `Bearer ${TMDB_KEY}` } });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as any).tv_results[0].original_name, '葬送のフリーレン');
});

test('a wrong key and no key: refused as TMDB refuses them', async () => {
  for (const key of ['not-the-key', null]) {
    const reply = await ask('/find/tt0388629?external_source=imdb_id', key);
    assert.equal(reply.status, wrongKey.status);
    assert.deepEqual(reply.json, refusal);
  }
});

test('an IMDb id TMDB does not know: found nothing, as TMDB answers', async () => {
  const reply = await ask('/find/tt0000001?external_source=imdb_id');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, { movie_results: [], person_results: [], tv_results: [], tv_episode_results: [], tv_season_results: [] });
});

test('a title or a path TMDB does not have: its 404', async () => {
  for (const path of ['/tv/1', '/movie/1/alternative_titles', '/search/tv?query=x']) {
    const reply = await ask(path);
    assert.equal(reply.status, 404, path);
    assert.deepEqual(reply.json, { success: false, status_code: 34, status_message: 'The resource you requested could not be found.' });
  }
});

test('the details with appended parts in another order carry the same parts', async () => {
  const reply = await ask('/movie/496243?append_to_response=alternative_titles,release_dates');
  const real = captured['/movie/496243?append_to_response=release_dates%2Calternative_titles'][1] as Record<string, unknown>;
  assert.equal(reply.status, 200);
  assertLayout(reply.json, real);
  assert.deepEqual(reply.json.alternative_titles, real.alternative_titles);
});

test('a part asked alone carries the title\'s id, as TMDB writes it', async () => {
  const reply = await ask('/tv/209867/alternative_titles');
  assert.equal(reply.json.id, 209867);
  assert.ok(reply.json.results.some((t: { title: string }) => t.title === 'Sousou no Frieren'));
});

test('every request the fake was asked is recorded, without the key', async () => {
  await ask('/find/tt6751668?external_source=imdb_id');
  assert.equal(fake.asked.at(-1), 'GET /3/find/tt6751668?external_source=imdb_id');
  assert.ok(fake.asked.every((a: string) => !a.includes(TMDB_KEY)));
});
