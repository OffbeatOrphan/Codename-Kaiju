// A list made while a place of the Title lookup failed is saved for a minute only, so the title is searched again soon
// after that place works again. One whose lookups all answered, or whose key is refused, is saved for the search cache's
// 2.5 h. Through the stream list; TVDB, TMDB, Cinemeta and the indexer are stand-ins, and the names are made up.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/failed-lookup-list.test.ts
import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { redirectConfigDir } from './redirect-config.ts';
import { until } from './stand-in-reactor.ts';

const redirected = redirectConfigDir('ck-failed-lookup-');
const { config, configData } = await import('../../src/config/index.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');
const { clearKeptSearches } = await import('../../src/indexers/searchCache.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { clearTvdbToken } = await import('../../src/idResolver.ts');
const { decodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');

/** How a place answers one kind of request: as usual, a status, or not until `timeOut()`. */
type Mode = 'ok' | 'timeout' | 401 | 404 | 500;
const usual: Record<'login' | 'remakes' | 'translation' | 'cinemeta', Mode> = { login: 'ok', remakes: 'ok', translation: 'ok', cinemeta: 'ok' };
const says = { ...usual };
const NATIVE = '유리 항구';
/** A show is told apart by its number; an odd one is Korean, and has its English name only by its translation. */
const NAMES: Record<string, string> = {};
const korean = (id: string) => Number(id) % 2 === 1;
const series = (id: string) => ({ id: Number(id), name: korean(id) ? `${NATIVE} ${id}` : NAMES[id], year: '2026', originalLanguage: korean(id) ? 'kor' : 'eng', nameTranslations: ['eng'] });
function answerOf(url: URL, params: Record<string, string>): { mode: Mode; data: unknown } {
  const p = url.pathname, id = /\d{4,}/.exec(p)?.[0] ?? '';
  if (url.host === 'v3-cinemeta.strem.io') return { mode: says.cinemeta, data: korean(id) ? {} : { meta: { id: `tt${id}`, name: NAMES[id], year: '2026', releaseInfo: '2026-' } } };
  if (url.host !== 'api4.thetvdb.com') return { mode: 404, data: {} };
  if (p === '/v4/login') return { mode: says.login, data: { data: { token: 'synthetic-token' } } };
  if (p === '/v4/search') return { mode: says.remakes, data: { data: [{ name: params.query, year: '2026' }, { name: params.query, year: '1994' }] } };
  if (/\/remoteid\//.test(p)) return { mode: 'ok', data: { data: [{ series: series(id) }] } };
  if (/\/translations\/eng$/.test(p)) return { mode: says.translation, data: { data: { name: NAMES[id] } } };
  if (/\/extended$/.test(p)) return { mode: 'ok', data: { data: series(id) } };
  if (/\/episodes\/default$/.test(p)) return { mode: 'ok', data: { data: { episodes: [1, 2].map(n => ({ id: Number(id) * 10 + n, seasonNumber: 1, number: n, name: `Pier ${n}` })) }, links: { next: null } } };
  return { mode: 404, data: {} };
}
const held: (() => void)[] = [];
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1') return cfg;
  cfg.adapter = async () => {
    const { mode, data } = answerOf(url, cfg.params ?? {});
    if (mode === 'timeout') {
      await new Promise<void>(end => { held.push(end); });
      throw new AxiosError('timeout of 5000ms exceeded', 'ECONNABORTED', cfg);
    }
    const status = typeof mode === 'number' ? mode : 200;
    const response = { data, status, statusText: '', headers: {}, config: cfg };
    if (status !== 200) throw new AxiosError(`Request failed with status code ${status}`, undefined, cfg, undefined, response);
    return response;
  };
  return cfg;
});

// The indexer has each show's own episodes and those of the 1994 version of its name.
let offered: string[] = [], searches = 0;
const server = http.createServer((req, res) => {
  searches++;
  const asked = new URL(req.url!, 'http://indexer').searchParams;
  const episode = asked.get('ep') ?? /E0?(\d+)/.exec(asked.get('q') ?? '')?.[1];
  const items = offered.filter(t => t.includes(`S01E0${Number(episode)}.`));
  res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
  res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="${items.length}"/>${
    items.map(t => `<item><title>${t}</title><guid>${t}</guid><link>http://127.0.0.1/${t}.nzb</link><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="3000000000"/></item>`).join('')}</channel></rss>`);
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));

const saved = { ...configData };
Object.assign(configData, {
  searchConfig: { tvdbApiKey: 'synthetic-key' }, play: { ...config.play!, whenToResolve: 'on-tile-selection' },
  indexers: [{ name: 'Main', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, apiKey: 'k', enabled: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q', 'season', 'ep'] } }],
});
/** What the app logged, kept out of the test's own output. */
const said: string[] = [];
for (const kind of ['log', 'warn', 'error'] as const) mock.method(console, kind, (...args: unknown[]) => { said.push(args.join(' ')); });
let clock = 0;
const now = Date.now;
mock.method(Date, 'now', () => now() + clock);
/** Move the app's clock on. The indexer's kept answers go at once: a list searched again within 30 minutes takes them, and is seen here by asking. */
const pass = (minutes: number) => { clock += minutes * 60_000 + 1000; clearKeptSearches(); };
beforeEach(() => { Object.assign(says, usual); clearTvdbToken(); clearSearchCache(); });
after(() => { mock.restoreAll(); axios.interceptors.request.eject(interceptor); server.closeAllConnections(); server.close(); Object.assign(configData, saved); redirected.restore(); });

/** A new show of this number. `own(n)`: its episode n; `other(n)`: that of the 1994 version of its name. */
const show = (id: number, name: string) => {
  NAMES[id] = name;
  const dotted = name.replace(/ /g, '.');
  const own = (n: number) => `${dotted}.2026.S01E0${n}.1080p.WEB-DL.H.264-AAAA`, other = (n: number) => `${dotted}.1994.S01E0${n}.1080p.WEB-DL.H.264-BBBB`;
  offered = [own(1), other(1), own(2), other(2)];
  return { own, other };
};
/** The names in the list of a title, and whether the indexer was asked for it. */
async function list(id: string): Promise<{ names: string[]; searched: boolean }> {
  const before = searches;
  const { streams } = await requestContext.run({ baseUrl: 'http://127.0.0.1', pathPrefix: '/stremio', manifestKey: 'laptop' }, () => streamsFor('series', id)) as { streams: { url?: string }[] };
  // A list that went out before the indexer's last answer is saved again with it: wait, before the clock moves on.
  const lines = (part: string) => said.filter(line => line.includes(part)).length;
  await until(() => lines('goes out while a search is still out') === lines('Late answer for'), 'the whole answer');
  const names = streams.map(s => decodeTileEnvelope(new URL(s.url!).searchParams.get('t') ?? '')?.title as string | undefined);
  return { names: names.filter((n): n is string => n !== undefined).sort(), searched: searches > before };
}

test('a remake check that failed: the list is searched again after a minute, and the other version is left out', async () => {
  const { own, other } = show(5002, 'Glass Harbor');
  says.remakes = 500;
  assert.deepEqual(await list('tt5002:1:1'), { names: [own(1), other(1)].sort(), searched: true });
  says.remakes = 'ok';
  assert.equal((await list('tt5002:1:1')).searched, false, 'saved for the minute');
  assert.deepEqual((await list('tt5002:1:2')).names, [own(2), other(2)].sort(), 'the next episode, asked in the minute the check is left alone');
  pass(1);
  assert.deepEqual(await list('tt5002:1:1'), { names: [own(1)], searched: true });
  assert.deepEqual(await list('tt5002:1:2'), { names: [own(2)], searched: true });
});

for (const by of ['imdb', 'tvdb'] as const) {
  test(`a name whose translation failed: the show has its Sources again after a minute (by its ${by} ID)`, async () => {
    const number = by === 'imdb' ? 5003 : 5005;
    const { own } = show(number, by === 'imdb' ? 'Stone Meadow' : 'Paper Orchard');
    const id = by === 'imdb' ? `tt${number}` : `tvdb:${number}`;
    says.translation = 500;
    assert.deepEqual((await list(`${id}:1:1`)).names, []);
    assert.deepEqual((await list(`${id}:1:2`)).names, [], 'the next episode, by the show kept without its name');
    says.translation = 'ok';
    pass(1);
    assert.ok((await list(`${id}:1:1`)).names.includes(own(1)));
    assert.ok((await list(`${id}:1:2`)).names.includes(own(2)));
  });
}

test('a check that fails only after the list went out: the saved list is kept for a minute from then', async () => {
  const { own } = show(5006, 'Amber Quay');
  says.remakes = 'timeout';
  assert.equal((await list('tt5006:1:1')).names.length, 2);
  held.splice(0).forEach(end => end());
  await until(() => said.some(line => line.includes('Remake detection failed for "Amber Quay"')), 'timed out');
  says.remakes = 'ok';
  assert.equal((await list('tt5006:1:1')).searched, false);
  pass(1);
  assert.deepEqual(await list('tt5006:1:1'), { names: [own(1)], searched: true });
});

test('two titles whose lookups join one TVDB login that fails: both lists are saved for a minute', async () => {
  const names = [show(5008, 'Velvet Pier'), show(5010, 'Copper Quay')].map(s => s.own(1));
  offered = names;
  says.login = 500;
  await Promise.all([list('tt5008:1:1'), list('tt5010:1:1')]);
  says.login = 'ok';
  pass(1);
  assert.deepEqual([(await list('tt5008:1:1')).searched, (await list('tt5010:1:1')).searched], [true, true]);
});

test('Cinemeta failed: a minute too', async () => {
  show(5012, 'Marble Jetty');
  says.cinemeta = 500;
  await list('tt5012:1:1');
  pass(1);
  assert.equal((await list('tt5012:1:1')).searched, true);
});

for (const [what, id, set] of [
  ['every lookup answered', 5014, {}],
  ['TVDB has no translation', 5017, { translation: 404 }],
  ['the TVDB key is refused, which a minute does not mend', 5018, { login: 401 }],
] as [string, number, Partial<typeof usual>][]) {
  test(`${what}: the list is saved as before`, async () => {
    show(id, `Quiet Lagoon ${id}`);
    Object.assign(says, set);
    assert.equal((await list(`tt${id}:1:1`)).searched, id !== 5017, 'a show with no Latin name is not searched by name');
    pass(120);
    assert.equal((await list(`tt${id}:1:1`)).searched, false);
    pass(31);
    assert.equal((await list(`tt${id}:1:1`)).searched, id !== 5017);
  });
}
