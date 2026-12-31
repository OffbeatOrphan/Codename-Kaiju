// The search cache (src/indexers/searchCache.ts): the same question to the same indexer is sent once in 30 minutes, equal
// questions at the same moment share one request, and only good answers are kept. The app's own list, search and door
// run; the indexers and the title service are stand-ins. The release names are made up.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/search-cache.test.ts
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { noneRests } from './local-indexers.ts';
import { captureLogs } from './capture-logs.ts';
import { redirectConfigDir } from './redirect-config.ts';
import { until } from './stand-in-reactor.ts';

const redirected = redirectConfigDir('ck-search-cache-');
const { configData } = await import('../../src/config/index.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');
const { fetchThroughDoor } = await import('../../src/indexers/door.ts');
const { line } = await import('../../src/indexers/line.ts');
const { ListSearch } = await import('../../src/indexers/listSearch.ts');
const { askSearchPage } = await import('../../src/indexers/searchPage.ts');
const { clearKeptSearches, searchCacheHolds } = await import('../../src/indexers/searchCache.ts');
const { usageOf, forgetUsage } = await import('../../src/indexers/usage.ts');
const { limits } = await import('../../src/limits.ts');
const { runTestSearch } = await import('../../src/parsers/indexerTestSearch.ts');
const { UsenetSearcher } = await import('../../src/parsers/usenetSearcher.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { getIndexerStats, resetAllStats } = await import('../../src/statsTracker.ts');
type RequestFor = import('../../src/indexers/door.ts').RequestFor;

const MINUTE = 60_000;
const rss = (titles: string[], { total = titles.length, used = 0 } = {}) =>
  `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>`
  + (used ? `<newznab:apilimits apiCurrent="${used}" apiMax="100"/>` : '') + `<newznab:response offset="0" total="${total}"/>`
  + titles.map(t => `<item><title>${t}</title><guid>${t}</guid><link>http://indexer.invalid/${t}.nzb</link><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="${9e9 + t.length}"/></item>`).join('')
  + '</channel></rss>';

type Answer = { status?: number; body?: string; hold?: boolean; never?: boolean };
/** A stand-in indexer: what it was asked, and `says`, its answer to each request. */
async function makeIndexer(name: string) {
  const asked: URLSearchParams[] = [];
  const held: (() => void)[] = [];
  const it = {
    name, asked, held, closed: 0,
    says: (_p: URLSearchParams): Answer => ({ body: rss([]) }),
    queries: () => asked.map(p => p.get('q')),
    entry: { name, url: '', apiKey: 'key-one', enabled: true, local: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] } },
  };
  const server = http.createServer((req, res) => {
    const p = new URL(req.url ?? '', 'http://x').searchParams;
    asked.push(p);
    res.once('close', () => { if (!res.writableFinished) it.closed++; });
    const { status = 200, body = '', hold, never } = it.says(p);
    const send = () => { res.writeHead(status, { 'Content-Type': 'application/xml' }); res.end(body); };
    if (never) return;
    if (hold) held.push(send); else send();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  it.entry.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  after(() => { server.closeAllConnections(); server.close(); });
  return it;
}
const one = await makeIndexer('One'), two = await makeIndexer('Two');

// The title service: every show has two seasons of five episodes.
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1') return cfg;
  const id = /^\/meta\/series\/(tt\d+)\.json$/.exec(url.pathname)?.[1];
  cfg.adapter = async () => {
    if (url.host !== 'v3-cinemeta.strem.io' || !id) throw new AxiosError(`no stand-in for ${url.host}`, 'ECONNREFUSED', cfg);
    const videos = [1, 2].flatMap(season => [1, 2, 3, 4, 5].map(episode => ({ id: `${id}:${season}:${episode}`, season, episode, number: episode, name: `Part ${episode}`, released: `202${season}-01-0${episode}T00:00:00.000Z` })));
    return { data: { meta: { id, imdb_id: id, type: 'series', name: 'Quokka Harbor', year: '2021', releaseInfo: '2021', country: 'United States', videos } }, status: 200, statusText: 'OK', headers: {}, config: cfg };
  };
  return cfg;
});

const saved = { ...configData }, savedLimits = { ...limits }, realLine = { ...line }, savedTimeout = process.env.SEARCH_TIMEOUT;
beforeEach(() => {
  noneRests();
  clearSearchCache();
  resetAllStats();
  for (const i of [one, two]) { i.asked.length = 0; i.held.length = 0; i.closed = 0; i.says = () => ({ body: rss([]) }); forgetUsage(i.name); }
  Object.assign(configData, { indexers: [one.entry, two.entry], searchConfig: {}, devDiagnostics: false, play: { ...saved.play, whenToResolve: 'on-tile-selection' } });
});
afterEach(() => {
  mock.timers.reset();
  Object.assign(limits, savedLimits); Object.assign(line, realLine);
  if (savedTimeout === undefined) delete process.env.SEARCH_TIMEOUT; else process.env.SEARCH_TIMEOUT = savedTimeout;
});
after(() => { axios.interceptors.request.eject(interceptor); clearSearchCache(); Object.assign(configData, saved); redirected.restore(); });

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { let out!: T; await captureLogs(async () => { out = await fn(); }); return out; };
/** A title's list as a player of `biome` gets it: what each entry shows. */
const list = (id: string, biome = 'a-test') => quiet(async () => {
  const { streams } = await requestContext.run({ baseUrl: 'http://127.0.0.1:7000', pathPrefix: '', manifestKey: biome }, () => streamsFor('series', id));
  return (streams as { name?: string; title?: string; description?: string }[]).map(s => [s.name, s.title, s.description]);
});
const LIST: RequestFor = { what: 'list', list: 1 };
const page = (indexer: { name: string; url: string; apiKey: string }, q = 'Quokka', more: Record<string, string | number> = {}, opts: { for?: RequestFor; stop?: AbortSignal } = {}) =>
  askSearchPage({ enabled: true, local: true, ...indexer } as never, { t: 'search', apikey: indexer.apiKey, q, ...more }, { for: LIST, timeoutMs: 5000, page: 1, ...opts });
const search = async (q: string) => {
  const s = new UsenetSearcher(one.entry as never, new ListSearch());
  const found = await quiet(() => s.search(q));
  return { s, titles: found.map(r => r.title) };
};

/** A season of Quokka Harbor on an indexer, posted by `group`: each episode, its season's pack and one of both seasons. */
const season = (group: string) => (p: URLSearchParams): Answer => {
  const q = p.get('q') ?? '';
  const episode = /S02E0(\d)/.exec(q)?.[1];
  return { body: rss(episode ? [`Quokka.Harbor.S02E0${episode}.1080p.WEB.H264-${group}`] : q.endsWith('S02') ? [`Quokka.Harbor.S02.1080p.BluRay.x264-${group}`] : q.endsWith('S01') ? [`Quokka.Harbor.S01-S02.2160p.WEB.H264-${group}`] : []) };
};
/** The list once every indexer's answer is in, `entries` Sources: the first may go out before the slower searches'. */
const wholeList = async (id: string, entries: number, biome?: string) => {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise(r => setImmediate(r))) {
    const l = await list(id, biome);
    if (l.length === entries + 1) return l.map(e => e.join('\n')).sort(); // and Pulse Hunt
  }
  throw new Error(`${id} never listed ${entries} Sources`);
};
const isPack = (p: URLSearchParams) => /S0\d$/.test(p.get('q') ?? '');

test('five episodes of a season send each season-pack search once to each indexer, and list the same', async () => {
  one.says = season('SEA'); two.says = season('REEF');
  const episodes = [1, 2, 3, 4, 5].map(e => `tt9931001:2:${e}`);
  const withCache = [];
  for (const id of episodes) withCache.push(await wholeList(id, 6));
  for (const i of [one, two]) {
    assert.deepEqual(i.asked.filter(isPack).map(p => p.get('q')).sort(), ['Quokka Harbor S01', 'Quokka Harbor S02'], i.name);
    assert.equal(new Set(i.queries()).size, i.queries().length, `${i.name} was asked nothing twice`);
  }

  const without = [];
  for (const id of episodes) { clearSearchCache(); without.push(await wholeList(id, 6)); }
  withCache.forEach((l, i) => assert.equal(l.filter(e => e.includes(`S02E0${i + 1}`)).length, 2, `episode ${i + 1}: each indexer's own release of it`));
  assert.deepEqual(withCache, without);
});

test('a kept season pack does not send the next episode\'s list out before the indexer answered for the episode', async () => {
  configData.indexers = [one.entry] as never;
  one.says = season('SEA');
  await wholeList('tt9931003:2:1', 3);
  one.says = p => ({ ...season('SEA')(p), hold: true });
  let out = false;
  const next = list('tt9931003:2:2').then(l => { out = true; return l; });
  await until(() => one.held.length > 0, 'the episode\'s search');
  for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
  assert.equal(out, false);
  one.held.forEach(send => send());
  assert.ok((await next).some(e => e.join().includes('S02E02')));
});

test('an indexer with every answer kept is not held up by another that is slow', async () => {
  one.says = season('SEA');
  two.says = () => ({ status: 500 });
  await wholeList('tt9931004:2:1', 3, 'biome-a');
  const before = one.asked.length;
  two.says = () => ({ body: rss([]), hold: true });
  assert.ok((await list('tt9931004:2:1', 'biome-b')).some(e => e.join().includes('S02E01')), 'the list is out while Two is still asked');
  assert.equal(one.asked.length, before);
  await until(() => two.held.length > 0, 'the slow one to be asked');
  two.says = () => ({ body: rss([]) });
  two.held.forEach(send => send());
});

test('two Biomes that open a title at the same moment share each request, and later ones take the kept answers', async () => {
  one.says = two.says = p => ({ body: rss(/E03/.test(p.get('q') ?? '') ? ['Quokka.Harbor.S02E03.1080p.WEB.H264-SEA'] : []) });
  const [a, b] = await Promise.all([list('tt9931002:2:3', 'biome-a'), list('tt9931002:2:3', 'biome-b')]);
  assert.ok(a.length > 0 && b.length > 0);
  for (const i of [one, two]) assert.equal(new Set(i.queries()).size, i.queries().length, `${i.name} was asked nothing twice`);

  await until(() => !!getIndexerStats('One') && !!getIndexerStats('Two'), 'both searches\' end');
  const before = one.asked.length, stats = structuredClone(getIndexerStats('One'));
  assert.ok((await list('tt9931002:2:3', 'biome-c')).length > 0);
  assert.equal(one.asked.length, before);
  assert.deepEqual(getIndexerStats('One'), stats, 'a list from kept answers leaves the statistics alone');
});

test('one of two who share a request stops: the other gets its answer; both stop: the request is cut off', async () => {
  one.says = () => ({ body: rss(['Shared']), hold: true });
  const first = new AbortController(), second = new AbortController();
  const a = page(one.entry, 'Quokka', {}, { stop: first.signal }), b = page(one.entry, 'Quokka', {}, { stop: second.signal });
  a.catch(() => {});
  await until(() => one.held.length === 1, 'the request');
  first.abort(new Error('left'));
  await assert.rejects(a, /left/);
  one.held[0]();
  assert.deepEqual((await b).reply.results.map(r => r.title), ['Shared']);
  assert.equal(one.asked.length, 1);

  const third = new AbortController(), fourth = new AbortController();
  const c = page(one.entry, 'Wombat', {}, { stop: third.signal }), d = page(one.entry, 'Wombat', {}, { stop: fourth.signal });
  c.catch(() => {}); d.catch(() => {});
  await until(() => one.held.length === 2, 'the second request');
  assert.equal(one.closed, 0);
  third.abort(new Error('left')); fourth.abort(new Error('left too'));
  // Who asks now is not handed the request that is being cut off.
  one.says = () => ({ body: rss(['Anew']) });
  assert.deepEqual((await page(one.entry, 'Wombat')).reply.results.map(r => r.title), ['Anew']);
  await assert.rejects(d, /left too/);
  await until(() => one.closed === 1, 'the request to be cut off');
});

test('one who has stopped already sends nothing', async () => {
  await assert.rejects(page(one.entry, 'Quokka', {}, { stop: AbortSignal.abort(new Error('gone')) }), /gone/);
  assert.equal(one.asked.length, 0);
});

const BAD: Record<string, Answer> = {
  'an HTTP error': { status: 500, body: 'broken' },
  'a refusal': { status: 429, body: 'Too Many Requests' },
  'an error sent with status 200': { body: '<?xml version="1.0"?><error code="500" description="Request limit reached"/>' },
  'half an answer': { body: rss(['Half', 'Other']).slice(0, -60) },
  'an empty body': { body: '' },
  'a web page': { body: '<html><head><title>Just a moment...</title></head><body/></html>' },
  'a time-out': { never: true },
};
for (const [what, answer] of Object.entries(BAD)) {
  test(`${what} is not kept: the next search asks again`, async () => {
    process.env.SEARCH_TIMEOUT = '1';
    one.says = () => answer;
    assert.deepEqual((await search('Quokka')).titles, []);
    const before = one.asked.length;
    noneRests(); // one that refused rests
    one.says = () => ({ body: rss(['Found']) });
    assert.deepEqual((await search('Quokka')).titles, ['Found']);
    assert.equal(one.asked.length, before + 1);
  });
}

test('an empty answer is kept', async () => {
  for (const body of [rss([]), '<rss><channel></channel></rss>']) {
    clearSearchCache(); one.asked.length = 0;
    one.says = () => ({ body });
    await search('Quokka'); await search('Quokka');
    assert.equal(one.asked.length, 1);
  }
});

test('another indexer, address, key, category or page never shares an answer', async () => {
  let n = 0;
  one.says = () => ({ body: rss([`Answer ${++n}`]) });
  const e = one.entry;
  const asks = [
    () => page(e), () => page({ ...e, name: 'Other' }), () => page({ ...e, url: `${e.url}/v2` }), () => page({ ...e, apiKey: 'key-two' }),
    () => page(e, 'Quokka', { cat: '5000' }), () => page(e, 'Quokka', { offset: 100 }), () => page(e, 'Quokka 2'),
  ];
  const all = async () => { const out = []; for (const ask of asks) out.push((await ask()).reply.results[0].title); return out; };
  const first = await all();
  assert.deepEqual(first, asks.map((_, i) => `Answer ${i + 1}`));
  assert.deepEqual(await all(), first);
  assert.equal(n, asks.length);
});

test('a kept answer takes no turn in the line and leaves "Used today" alone', async () => {
  let turns = 0;
  line.waitForTurn = async () => { turns++; return () => {}; };
  one.says = p => ({ body: rss([], { used: p.get('q') === 'Quokka' ? 10 : 11 }) });
  await search('Quokka');
  await search('Wombat');
  await search('Quokka');
  assert.equal(turns, 2);
  assert.equal(usageOf('One')?.searches, 11);
});

test('a kept answer does not hide an indexer that fails now', async () => {
  one.says = () => ({ body: rss(['First'], { total: 3 }) });
  await search('Quokka');
  one.says = () => ({ status: 429, body: 'Too Many Requests' });

  // The same search, and another the indexer refuses.
  const { s } = await search('Quokka');
  assert.deepEqual([s.failure(), s.answeredAny(), s.askedNothing()], [undefined, true, true]);
  await quiet(() => s.search('Wombat'));
  assert.match(s.failure() ?? '', /answered 429/);
  assert.deepEqual([s.answeredAny(), s.allAnswered(), s.askedNothing()], [false, false, false]);

  // The kept first page, and a further one it refuses.
  noneRests();
  const paged = new UsenetSearcher(one.entry as never, new ListSearch());
  const found = await quiet(() => paged.search('Quokka', undefined, { enabled: true, maxPages: 1 }));
  assert.deepEqual(found.map(r => r.title), ['First']);
  assert.match(paged.failure() ?? '', /answered 429/);
});

test('changing a returned list never changes the kept answer, nor that of one who shared its request', async () => {
  one.says = () => ({ body: rss(['Clean']) });
  const [a, b] = await Promise.all([page(one.entry), page(one.entry)]);
  a.reply.results[0].title = 'Changed';
  a.reply.results[0].attributes!.size = '1';
  a.reply.results.push(a.reply.results[0]);
  const kept = await page(one.entry);
  assert.deepEqual([a.from, b.from, kept.from], ['sent', 'joined', 'kept']);
  assert.deepEqual(kept.reply, b.reply);
  assert.equal(kept.reply.results[0].title, 'Clean');
  assert.equal(one.asked.length, 1);
});

test('answers go after 30 minutes by themselves, and one is asked for again', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await page(one.entry);
  mock.timers.tick(30 * MINUTE - 1);
  assert.equal((await page(one.entry)).from, 'kept');
  assert.equal(searchCacheHolds().answers, 1);
  mock.timers.tick(1);
  assert.deepEqual(searchCacheHolds(), { answers: 0, size: 0 });
  assert.equal((await page(one.entry)).from, 'sent');
});

test('the memory is bounded: the oldest go first, and one larger than all of it is not kept', async () => {
  one.says = p => ({ body: rss([p.get('q') === 'Huge' ? 'x'.repeat(200) : 'y']) });
  await page(one.entry, 'A');
  const { size } = searchCacheHolds();
  limits.searchCacheBytes = size * 2;
  await page(one.entry, 'B');
  await page(one.entry, 'C');
  assert.deepEqual(searchCacheHolds(), { answers: 2, size: size * 2 });
  assert.deepEqual([(await page(one.entry, 'B')).from, (await page(one.entry, 'C')).from], ['kept', 'kept']);
  assert.equal((await page(one.entry, 'A')).from, 'sent');

  limits.searchCacheBytes = size + 100;
  clearKeptSearches();
  await page(one.entry, 'A');
  await page(one.entry, 'Huge');
  assert.deepEqual(searchCacheHolds(), { answers: 1, size });
});

test('it says how many answers it holds and is cleared, by Clear cache too; what was under way is not kept', async () => {
  await page(one.entry, 'A');
  await page(one.entry, 'B');
  assert.equal(searchCacheHolds().answers, 2);
  assert.ok(searchCacheHolds().size > 0);
  assert.equal(clearKeptSearches(), 2);
  assert.deepEqual(searchCacheHolds(), { answers: 0, size: 0 });

  one.says = () => ({ body: rss(['Late']), hold: true });
  const late = page(one.entry, 'A');
  await until(() => one.held.length === 1, 'the request');
  clearSearchCache();
  one.held[0]();
  assert.deepEqual((await late).reply.results.map(r => r.title), ['Late']);
  assert.equal(searchCacheHolds().answers, 0);
});

test('a newer list that joins a request in the line gives it its number', async () => {
  let turn = () => {};
  let waits: RequestFor | undefined;
  line.waitForTurn = asked => { waits = asked.for; return new Promise(go => { turn = () => go(() => {}); }); };
  const older = { what: 'list', list: 4 } as const;
  const a = page(one.entry, 'Quokka', {}, { for: older });
  await until(() => waits !== undefined, 'the line');
  const b = page(one.entry, 'Quokka', {}, { for: { what: 'list', list: 9 } });
  const c = page(one.entry, 'Quokka', {}, { for: { what: 'list', list: 2 } });
  assert.equal((waits as { list?: number }).list, 9);
  assert.equal(older.list, 4, 'the older list keeps its own number');
  turn();
  await Promise.all([a, b, c]);
  assert.equal(one.asked.length, 1);
});

test('everyone who shares a request is told while it waits in the line, who joins later too', async () => {
  let its: Extract<RequestFor, { what: 'list' }> | undefined, turn = () => {};
  line.waitForTurn = asked => { its = asked.for as typeof its; its!.inLine?.(true); return new Promise(go => { turn = () => { its!.inLine?.(false); go(() => {}); }; }); };
  const told: string[] = [];
  const asker = (who: string, list: number) => ({ for: { what: 'list' as const, list, inLine: (waits: boolean) => { told.push(`${who} ${waits}`); } } });
  const a = page(one.entry, 'Quokka', {}, asker('older', 4));
  await until(() => its !== undefined, 'the line');
  const b = page(one.entry, 'Quokka', {}, asker('newer', 9));
  turn();
  await Promise.all([a, b]);
  assert.deepEqual(told, ['older true', 'newer true', 'older false', 'newer false']);
});

test('a test search asks the indexer each time', async () => {
  await page(one.entry, 'test');
  for (let i = 0; i < 2; i++) assert.equal((await quiet(() => runTestSearch(fetchThroughDoor, one.entry.url, 'key-one', 'ua', { local: true, indexer: 'One' }))).ok, true);
  assert.equal(one.asked.length, 3);
});
