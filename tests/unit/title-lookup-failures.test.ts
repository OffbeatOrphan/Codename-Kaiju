// A request to TVDB that failed or timed out is no answer: the Title lookup never keeps it as "no remake" or "no English
// name" for a day, however late it fails, and leaves TVDB alone for a minute before it asks the same thing again. A real
// "no" is kept a day. Through resolveTitle, which the stream list calls; TVDB and Cinemeta are stand-ins.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/title-lookup-failures.test.ts
import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { configData } from '../../src/config/index.ts';
import { lookUpFilmTvdbId, resolveTitle, LOOKUP_LIMIT_MS, type ResolvedTitleInfo } from '../../src/addon/titleResolver.ts';
import { clearTvdbToken, detectRemake } from '../../src/idResolver.ts';
import { captureLogs } from './capture-logs.ts';

/** How TVDB answers one kind of request: as usual, a status, no answer in the request's own time, or `none` (it has none). */
type Mode = 'ok' | 'none' | 'timeout' | 404 | 500;
const usual: Record<'search' | 'translation' | 'episodeName', Mode> = { search: 'ok', translation: 'ok', episodeName: 'ok' };
const tvdb = { ...usual };
const SHOW = 'Glass Harbor', NATIVE = '유리 항구';
/** Shows are told apart by their TVDB ID; an odd one is Korean. */
const korean = (id: string) => Number(id) % 2 === 1;
const series = (id: string) => ({ id: Number(id), name: korean(id) ? `${NATIVE} ${id}` : `${SHOW} ${id}`, year: '2026',
  originalLanguage: korean(id) ? 'kor' : 'eng', nameTranslations: ['eng'] });
/** What each request asked TVDB for, in order. */
const asked: string[] = [];

function answerOf(url: URL, params: Record<string, string>): { mode: Mode; data: unknown } {
  const path = url.pathname;
  if (path === '/v4/login') return { mode: 'ok', data: { data: { token: 'synthetic-token' } } };
  const remote = /\/remoteid\/tt(\d+)$/.exec(path);
  if (remote) return { mode: 'ok', data: { data: [{ movie: series(remote[1]) }, { series: series(remote[1]) }] } };
  const extended = /\/series\/(\d+)\/extended$/.exec(path);
  if (extended) return { mode: 'ok', data: { data: series(extended[1]) } };
  const english = /\/(?:series|movies)\/(\d+)\/translations\/eng$/.exec(path);
  if (english) return { mode: tvdb.translation, data: { data: tvdb.translation === 'none' ? {} : { name: `${SHOW} ${english[1]}` } } };
  if (path === '/v4/search') {
    const found = [{ name: params.query, year: '2026' }, { name: params.query, year: '1994' }];
    return { mode: tvdb.search, data: { data: tvdb.search === 'none' ? [] : found } };
  }
  const episode = /\/episodes\/(\d+)\/translations\/eng$/.exec(path);
  if (episode) return { mode: tvdb.episodeName, data: { data: { name: 'The Pier' } } };
  const episodes = /\/series\/(\d+)\/episodes\/default$/.exec(path);
  if (episodes) return { mode: 'ok', data: { data: { episodes: [{ id: Number(episodes[1]) * 10, seasonNumber: 1, number: 1, name: korean(episodes[1]) ? '부두' : 'The Pier', nameTranslations: ['eng'] }] }, links: { next: null } } };
  return { mode: 404, data: {} };
}

/** The requests TVDB holds until their own time is up; `timeOut` ends those held now, as axios does after 5 s. */
const held: (() => void)[] = [];
const timeOut = () => { for (const end of held.splice(0)) end(); };
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  cfg.adapter = async () => {
    const { mode, data } = url.host === 'api4.thetvdb.com' ? answerOf(url, cfg.params ?? {}) : { mode: 500 as Mode, data: {} };
    if (url.host === 'api4.thetvdb.com') asked.push(url.pathname);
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

const saved = configData.searchConfig;
configData.searchConfig = { tvdbApiKey: 'synthetic-key' };
let clock = 0;
const now = Date.now;
mock.method(Date, 'now', () => now() + clock);
/** Move the app's clock on. */
const pass = (minutes: number) => { clock += minutes * 60_000 + 1000; };
beforeEach(() => { Object.assign(tvdb, usual); asked.length = 0; clearTvdbToken(); });
after(() => { mock.restoreAll(); axios.interceptors.request.eject(interceptor); configData.searchConfig = saved; });

/** A lookup that waits for no held request: under the 2 s it would wait, with room for a busy machine. */
const NO_WAIT_MS = LOOKUP_LIMIT_MS - 100;
const timesAsked = (part: RegExp) => asked.filter(p => part.test(p)).length;
const SEARCH = /^\/v4\/search$/, TRANSLATION = /\/series\/\d+\/translations\/eng$/;

async function lookUp(tvdbId: number, by: 'imdb' | 'tvdb' = 'imdb'): Promise<ResolvedTitleInfo & { ms: number }> {
  let info: ResolvedTitleInfo | undefined;
  const at = performance.now();
  await captureLogs(async () => { info = by === 'imdb' ? await resolveTitle('series', `tt${tvdbId}`, 1, 1) : await resolveTitle('series', `tvdb:${tvdbId}`, 1, 1, tvdbId); });
  return { ...info!, ms: performance.now() - at };
}
/** A lookup TVDB holds a request of: it ends at its 2 s, then that request times out. Whether it brought facts after all. */
async function lookUpHeld(tvdbId: number, by: 'imdb' | 'tvdb' = 'imdb') {
  const info = await lookUp(tvdbId, by);
  // Its own 2 s, with room for a busy machine, but under the 5 s TVDB's request may take
  assert.ok(info.ms >= LOOKUP_LIMIT_MS - 50 && info.ms < 4900, `the lookup took ${info.ms} ms`);
  let late: boolean | undefined;
  await captureLogs(async () => {
    void info.lateFacts!.then(got => { late = got; });
    // One that ends may let the next out, held too: each times out until the lookup's sources are all done
    while (late === undefined) { timeOut(); await new Promise(turn => setImmediate(turn)); }
  });
  return { info, late };
}

test('a remake check that times out after the 2 s is not kept as "no remake"', async () => {
  tvdb.search = 'timeout';
  const { info, late } = await lookUpHeld(1002);
  assert.equal(info.hasRemake, undefined);
  assert.equal(late, false, 'a failure brings no facts: the saved list stays');
  tvdb.search = 'ok';
  pass(1);
  assert.equal((await lookUp(1002)).hasRemake, true, 'asked again, and found');
});

test('a remake check that fails is not asked again on every request while TVDB is down, and costs them no wait', async () => {
  tvdb.search = 'timeout';
  await lookUpHeld(1004);
  for (let i = 0; i < 3; i++) {
    const { ms, hasRemake } = await lookUp(1004);
    assert.ok(ms < NO_WAIT_MS, `the next lookup took ${ms} ms`);
    assert.equal(hasRemake, undefined, 'not known, never "no"');
  }
  assert.equal(timesAsked(SEARCH), 1, 'asked once in the minute');
  tvdb.search = 500;
  pass(1);
  await lookUp(1004);
  await lookUp(1004);
  assert.equal(timesAsked(SEARCH), 2, 'once more in the next minute');
});

test('a real "no remake" is kept', async () => {
  tvdb.search = 'none';
  assert.equal((await lookUp(1006)).hasRemake, false);
  tvdb.search = 'ok';
  pass(60);
  assert.equal((await lookUp(1006)).hasRemake, false);
  assert.equal(timesAsked(SEARCH), 1);
});

test('no TVDB key is no failure: the remake check is asked at once when one is set', async () => {
  const key = configData.searchConfig;
  configData.searchConfig = {};
  // With no key TVDB gives no name, so the check is asked by a name of its own
  try { await captureLogs(async () => { assert.equal(await detectRemake('Glass Pier'), undefined); }); } finally { configData.searchConfig = key; }
  await captureLogs(async () => { assert.equal(await detectRemake('Glass Pier'), true); });
});

for (const by of ['imdb', 'tvdb'] as const) {
  const id = by === 'imdb' ? 2001 : 3001;
  test(`a TVDB translation that fails is not kept as "none", nor is the show without it (by its ${by} ID)`, async () => {
    tvdb.translation = 500;
    const failed = await lookUp(id, by);
    assert.equal(failed.title, '', 'no place gives a Latin name');
    assert.equal(failed.year, '2026', 'TVDB\'s other facts are used');
    const once = timesAsked(TRANSLATION);
    await lookUp(id, by);
    assert.equal(timesAsked(TRANSLATION), once, 'not asked again within the minute');
    tvdb.translation = 'ok';
    pass(1);
    assert.equal((await lookUp(id, by)).title, `${SHOW} ${id}`, 'asked again, and named');
  });

  test(`one that times out after the 2 s is not kept either, and the show's other facts come at once meanwhile (by its ${by} ID)`, async () => {
    tvdb.translation = 'timeout';
    const { late } = await lookUpHeld(id + 2, by);
    assert.equal(late, true, 'TVDB\'s other facts came late');
    const next = await lookUp(id + 2, by);
    assert.ok(next.ms < NO_WAIT_MS, `the next lookup took ${next.ms} ms`);
    assert.equal(next.year, '2026');
    assert.equal(next.title, '');
    tvdb.translation = 'ok';
    pass(1);
    assert.equal((await lookUp(id + 2, by)).title, `${SHOW} ${id + 2}`, 'asked again, and named');
  });

  for (const none of [404, 'none'] as const) {
    test(`a translation TVDB does not have (${none}) is kept (by its ${by} ID)`, async () => {
      const show = id + (none === 404 ? 4 : 6);
      tvdb.translation = none;
      assert.equal((await lookUp(show, by)).title, '');
      const once = timesAsked(TRANSLATION);
      tvdb.translation = 'ok';
      pass(60);
      assert.equal((await lookUp(show, by)).title, '');
      assert.equal(timesAsked(TRANSLATION), once);
    });
  }
}

test('an episode name whose translation times out late is not kept in the other script', async () => {
  tvdb.episodeName = 'timeout';
  await lookUpHeld(4001);
  tvdb.episodeName = 'ok';
  pass(1);
  assert.equal((await lookUp(4001)).episodeName, 'The Pier', 'asked again, and named');
});

test('a film\'s name whose translation fails while its TVDB ID is looked up is kept for a minute only', async () => {
  tvdb.translation = 500;
  // Kaiju Search looks a film's ID up; the name it brings is read when the same title is opened as a show
  await captureLogs(async () => { assert.deepEqual(await lookUpFilmTvdbId('tt5001'), { idParam: 'tvdbid', idValue: '5001' }); });
  tvdb.translation = 'ok';
  assert.equal((await lookUp(5001)).title, '', 'kept for the minute');
  pass(1);
  assert.equal((await lookUp(5001)).title, `${SHOW} 5001`, 'asked again, and named');
});
