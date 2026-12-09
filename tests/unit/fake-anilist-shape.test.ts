// The fake AniList must answer as real AniList (GraphQL, graphql.anilist.co) does. tests/fixtures/anilist/ holds
// the calls captured on 2026-12-01 for the 10 anime proof titles (README there): each is asked of the fake, and its
// status and layout must be the captured reply's. GraphQL answers only the fields a query asks, so a narrower query
// gets only those, with the captured values.
// Run: npm run test:unit
// AniList's `media` and `Media` are quoted where a deepEqual compares them: byte-compare-guard reads the word as bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeAnilist } from '../integration/parity/fake-anilist.mjs';
import { assertLayout, loopback } from './reply-layout.ts';

interface Call { query: string; variables: Record<string, unknown>; status: number; body: unknown }
const calls: Call[] = JSON.parse(readFileSync(new URL('../fixtures/anilist/proof-titles.json', import.meta.url), 'utf8'));

const net = loopback();
test.after(() => net.closeAll());
const fake = await createFakeAnilist(net.listen, calls);

async function ask(query: string, variables: Record<string, unknown> = {}) {
  const res = await fetch(fake.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  return { status: res.status, json: (await res.json()) as any };
}

calls.forEach((c, i) => {
  test(`captured call ${i} (${JSON.stringify(c.variables)}): AniList's status and layout`, async () => {
    const reply = await ask(c.query, c.variables);
    assert.equal(reply.status, c.status);
    assertLayout(reply.json, c.body);
  });
});

test('a search answers the captured entries in AniList\'s order, with only the fields asked', async () => {
  const reply = await ask('query ($s: String) { Page(perPage: 3) { media(search: $s, type: ANIME) { id title { romaji } } } }', { s: '葬送のフリーレン' });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, { data: { Page: { 'media': [
    { id: 154587, title: { romaji: 'Sousou no Frieren' } },
    { id: 170068, title: { romaji: 'Sousou no Frieren: ●● no Mahou' } },
    { id: 189513, title: { romaji: 'Sousou no Frieren: ●● no Mahou Part 2' } },
  ] } } });
});

test('a search filtered by format keeps only that format', async () => {
  const reply = await ask('{ Page { media(search: "葬送のフリーレン", format: TV) { id format } } }');
  assert.deepEqual(reply.json.data.Page['media'], [{ id: 154587, format: 'TV' }, { id: 182255, format: 'TV' }, { id: 209939, format: 'TV' }]);
});

test('an entry by id, its sequel links followed by id, with an alias', async () => {
  const first = await ask('query ($id: Int) { Media(id: $id) { id relations { edges { relationType node { id format } } } } }', { id: 154587 });
  const sequel = first.json.data.Media.relations.edges.find((e: { relationType: string }) => e.relationType === 'SEQUEL').node;
  assert.deepEqual(sequel, { id: 182255, format: 'TV' });
  const second = await ask(`{ season: Media(id: ${sequel.id}) { title { romaji english } seasonYear } }`);
  assert.deepEqual(second.json, { data: { season: { title: { romaji: 'Sousou no Frieren 2nd Season', english: 'Frieren: Beyond Journey’s End Season 2' }, seasonYear: 2026 } } });
});

test('a search AniList finds nothing for: an empty page, and Media\'s 404', async () => {
  assert.deepEqual((await ask('{ Page { media(search: "no such show") { id } } }')).json, { data: { Page: { 'media': [] } } });
  const one = await ask('{ Media(search: "no such show") { id } }');
  assert.equal(one.status, 404);
  assert.deepEqual(one.json, { errors: [{ message: 'Not Found.', status: 404, locations: [{ line: 1, column: 3 }] }], data: { 'Media': null } });
});

test('a field AniList does not have: its 400', async () => {
  const reply = await ask('{ Media(id: 154587) {\n  id noSuchField } }');
  assert.equal(reply.status, 400);
  assert.deepEqual(reply.json, { errors: [{ message: 'Cannot query field "noSuchField" on type "Media".', status: 400, locations: [{ line: 2, column: 6 }] }], data: null });
});

test('every query the fake was asked is recorded with its variables', async () => {
  await ask('query ($id: Int) { Media(id: $id) { id } }', { id: 21 });
  assert.deepEqual(fake.asked.at(-1), { query: 'query ($id: Int) { Media(id: $id) { id } }', variables: { id: 21 } });
});
