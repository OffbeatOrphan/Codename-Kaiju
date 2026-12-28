// POST /api/indexers saves an indexer as given, untested (the browser suites seed one this way). It saves only an
// entry of the right form: name, key and address are text, the paging fields are a yes/no and a whole number from 1 to
// 10. And an entry of another form that is already saved does not stop Add indexer from answering.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-seed-route-checks.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createIndexerRoutes } from '../../src/routes/indexers.ts';
import type { UsenetIndexer } from '../../src/types.ts';
import { captureLogs } from './capture-logs.ts';

const servers: http.Server[] = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

/** The routes over a list of saved indexers, with a test search that passes. */
async function routes(saved: UsenetIndexer[] = []) {
  const app = express();
  app.use(express.json());
  app.use('/api/indexers', createIndexerRoutes({
    getIndexers: () => saved,
    addIndexer: (ix) => {
      if (saved.some(i => i.name === ix.name)) throw new Error('Indexer with this name already exists');
      const added = { ...ix, enabled: true };
      saved.push(added);
      return added;
    },
    fetchIndexerCaps: async () => { throw new Error('none'); },
    fetchFromIndexer: async () => ({ ok: true, status: 200, statusText: 'OK', text: async () => '<rss><channel><item/></channel></rss>' }),
  }));
  const server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/indexers`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    return { status: r.status, json: await r.json() as Record<string, unknown> };
  };
  return { saved, post };
}

const GOOD = { name: 'Seeded', url: 'http://127.0.0.1:9/api', apiKey: 'synthetic' };

test('an entry of the right form is saved as before: 201, a local address, unknown fields left out', async () => {
  const { saved, post } = await routes();
  const r = await post('', { ...GOOD, enabled: false, timeout: 99, somethingElse: { a: 1 } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json, { name: 'Seeded', url: 'http://127.0.0.1:9/api', hasKey: true, enabled: true });
  assert.deepEqual(saved, [{ name: 'Seeded', url: 'http://127.0.0.1:9/api', apiKey: 'synthetic', enabled: true }]);

  const full = await post('', { name: '  Paged ', url: 'https://paged.example', apiKey: ' k ', website: 'https://paged.example/profile', pagination: true, maxPages: 10,
    caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: [] } });
  assert.equal(full.status, 201);
  assert.deepEqual(saved[1], { name: 'Paged', url: 'https://paged.example/api', apiKey: 'k', website: 'https://paged.example/profile', pagination: true, maxPages: 10,
    caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: [] }, enabled: true });
  for (const maxPages of [1, 3]) assert.equal((await post('', { ...GOOD, name: `Pages ${maxPages}`, pagination: false, maxPages })).status, 201);
});

const BAD: [string, Record<string, unknown>][] = [
  ['a name that is a number', { name: 123 }],
  ['a name that is a list', { name: ['Seeded'] }],
  ['a name that is an object', { name: { toLowerCase: 'x' } }],
  ['a name of spaces only', { name: '   ' }],
  ['no name', { name: undefined }],
  ['a key that is a yes/no', { apiKey: true }],
  ['a key that is a number', { apiKey: 5 }],
  ['a key of spaces only', { apiKey: ' ' }],
  ['an address that is a number', { url: 5 }],
  ['an address that is a list', { url: ['http://127.0.0.1:9/api'] }],
  ['an address that is no web address', { url: 'file:///etc/hosts' }],
  ['a website that is no web address', { website: 'javascript:alert(1)' }],
  ['a website that is a number', { website: 7 }],
  ['paging that is text', { pagination: 'yes' }],
  ['paging that is a number', { pagination: 1 }],
  ['0 pages', { maxPages: 0 }],
  ['11 pages', { maxPages: 11 }],
  ['a million pages', { maxPages: 1_000_000 }],
  ['half a page', { maxPages: 2.5 }],
  ['pages as text', { maxPages: '3' }],
  ['pages below zero', { maxPages: -1 }],
  ['caps that are text', { caps: 'q,imdbid' }],
  ['caps whose list is text', { caps: { movieSearchParams: 'q' } }],
  ['caps whose list holds a number', { caps: { tvSearchParams: ['q', 5] } }],
  ['caps whose version is text', { caps: { version: '2' } }],
];
for (const [what, change] of BAD) {
  test(`an entry with ${what} is refused with 400 and nothing is saved`, async () => {
    const { saved, post } = await routes();
    const r = await post('', { ...GOOD, ...change });
    assert.equal(r.status, 400);
    assert.equal(typeof r.json.error, 'string');
    assert.deepEqual(Object.keys(r.json), ['error']);
    assert.deepEqual(saved, []);
  });
}

test('a body that is no entry, and a name saved already, are refused with 400', async () => {
  const { saved, post } = await routes();
  // What the body reader lets through that is no entry: a list, and an object with nothing in it.
  for (const body of [[], [GOOD], {}]) assert.equal((await post('', body)).status, 400, JSON.stringify(body));
  assert.equal((await post('', GOOD)).status, 201);
  const again = await post('', GOOD);
  assert.deepEqual([again.status, again.json], [400, { error: 'Indexer with this name already exists' }]);
  assert.equal(saved.length, 1);
});

test('Add indexer answers when a saved entry has a name that is no text', async () => {
  const odd = [{ name: 123, url: 'http://127.0.0.1:9/api', apiKey: 'k', enabled: true }, { url: 'http://127.0.0.1:9/b/api', apiKey: 'k', enabled: true },
    { name: null, url: 'x', apiKey: 'k', enabled: true }] as unknown as UsenetIndexer[];
  const { saved, post } = await routes(odd);
  let added: Awaited<ReturnType<typeof post>> | undefined;
  await captureLogs(async () => { added = await post('/add', { name: 'New one', url: 'http://127.0.0.1:9/new/api', apiKey: 'k' }); });
  assert.equal(added?.status, 200, JSON.stringify(added?.json));
  assert.equal(saved.at(-1)?.name, 'New one');
  let same: Awaited<ReturnType<typeof post>> | undefined;
  await captureLogs(async () => { same = await post('/add', { name: 'new ONE', url: 'http://127.0.0.1:9/new/api', apiKey: 'k' }); });
  assert.equal(same?.status, 409);
});

test('Add indexer refuses a website that is not a web address, and saves one that is', async () => {
  const { saved, post } = await routes();
  for (const website of ['javascript:alert(1)', 'file:///etc/hosts', 7]) {
    const r = await post('/add', { name: 'Bad site', url: 'http://127.0.0.1:9/api', apiKey: 'k', website });
    assert.equal(r.status, 400, String(website));
    assert.equal(r.json.ok, false);
    assert.deepEqual(saved, []);
  }
  let ok: Awaited<ReturnType<typeof post>> | undefined;
  await captureLogs(async () => {
    ok = await post('/add', { name: 'Good site', url: 'http://127.0.0.1:9/api', apiKey: 'k', website: 'https://indexer.example/profile' });
  });
  assert.equal(ok?.status, 200, JSON.stringify(ok?.json));
  assert.equal(saved[0]?.website, 'https://indexer.example/profile');
});
