// The fake TVDB must answer in real TVDB v4's reply layout. Fixtures in tests/fixtures/tvdb/ are
// replies captured from api4.thetvdb.com on 2026-11-23; only the status and the layout (fields, nesting, types)
// are compared, never values.
// Run: npm run test:unit
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createFakeTvdb } from '../integration/parity/fake-tvdb.mjs';
import { assertLayout } from './reply-layout.ts';

interface Capture { status: number; body: unknown }
const capture = (name: string): Capture => JSON.parse(readFileSync(new URL(`../fixtures/tvdb/${name}`, import.meta.url), 'utf8'));

const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener) => {
  const s = http.createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
};
test.after(() => { for (const s of servers) s.close(); });

const fake = await createFakeTvdb(listen);
fake.addShow('tt0115147', 'Codename Kaiju Daily Shape', [{ season: 1, episode: 1, aired: '2026-11-02' }, { season: 1, episode: 2, aired: '2026-11-03' }]);

async function ask(path: string, { token, body }: { token?: string; body?: unknown } = {}): Promise<Capture> {
  const res = await fetch(`${fake.url}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

function assertAnswersAs(reply: Capture, name: string): void {
  const real = capture(name);
  assert.equal(reply.status, real.status, `${name}: TVDB's status`);
  assertLayout(reply.body, real.body);
}

const login = await ask('/v4/login', { body: { apikey: fake.key } });
const token = (login.body as { data: { token: string } }).data.token;

test('login with the key: the real layout', () => assertAnswersAs(login, 'tvdb-v4-login.json'));

test('login with a wrong key: refused as TVDB refuses it', async () => {
  assertAnswersAs(await ask('/v4/login', { body: { apikey: 'not-the-key' } }), 'tvdb-v4-login-wrong-key.json');
});

test('a call without the token: refused as TVDB refuses it', async () => {
  assertAnswersAs(await ask('/v4/search/remoteid/tt0115147'), 'tvdb-v4-no-token.json');
});

test('search by IMDB id: the real layout', async () => {
  assertAnswersAs(await ask('/v4/search/remoteid/tt0115147', { token }), 'tvdb-v4-search-remoteid.json');
});

test('a show\'s episodes: the real layout, links with total_items and page_size', async () => {
  const found = await ask('/v4/search/remoteid/tt0115147', { token });
  const id = (found.body as { data: { series: { id: number } }[] }).data[0].series.id;
  assertAnswersAs(await ask(`/v4/series/${id}/episodes/default?page=0`, { token }), 'tvdb-v4-series-episodes-default.json');
});

test('the episodes of a series TVDB does not know: refused as TVDB refuses it', async () => {
  assertAnswersAs(await ask('/v4/series/1/episodes/default?page=0', { token }), 'tvdb-v4-series-unknown.json');
});

// The 15 proof titles: the fake answers each captured request with the capture itself (status and body,
// trimmed as tests/fixtures/tvdb/README.md says), and names a request it holds no capture for when the show or film is
// one of them.
const proofTitles: Record<string, Capture> = JSON.parse(readFileSync(new URL('../fixtures/tvdb/proof-titles.json', import.meta.url), 'utf8'));
const proof = await createFakeTvdb(listen, proofTitles);
const proofToken = async () => {
  const res = await fetch(`${proof.url}/v4/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apikey: proof.key }) });
  return ((await res.json()) as { data: { token: string } }).data.token;
};

test('the proof titles: every captured request answers as captured', async () => {
  const token = await proofToken();
  const paths = Object.keys(proofTitles);
  for (const kind of ['/v4/search/remoteid/', '/extended', '/translations/', '/episodes/default?page=']) {
    assert.ok(paths.some(p => p.includes(kind)), `the captures hold ${kind}`);
  }
  for (const path of paths) {
    const res = await fetch(`${proof.url}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const { status, body: json } = proofTitles[path];
    assert.equal(res.status, status, `${path}: TVDB's status`);
    assert.deepEqual(await res.json(), json, path);
  }
});

test('the proof titles: a request not captured for one of them is named, not answered', async () => {
  const token = await proofToken();
  const res = await fetch(`${proof.url}/v4/series/424536/episodes/official?page=0`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 500);
  assert.match(((await res.json()) as { fake: string }).fake, /holds no \/v4\/series\/424536\/episodes\/official\?page=0 for series\/424536/);
});
