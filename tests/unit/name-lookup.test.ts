// The name lookup's services: TMDB and TVDB together, Cinemeta only when no key is set. Their replies here are
// written in each service's layout from what a trial recorded of the real ones
// (for odd names seen in real searches): names, years and IDs as the services gave them, nothing else. No real
// reply of these search requests is captured: the trial kept the fields only. Any other request is refused.
// Run: npm run test:unit
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { configData } from '../../src/config/index.ts';
import { listRuleForTitle } from '../../src/addon/listRule.ts';
import { serviceNameLookup, type NameQuery } from '../../src/lookups/nameLookup.ts';
import { sureFirst, type FlowTitle } from '../../src/parsers/searchFlow.ts';
import { captureLogs } from './capture-logs.ts';

/** A reply: its status and body, and how long the service takes to give it (ms), when it is slow. */
type Reply = [number, unknown, number?];
let replies: Record<string, Reply> = {};
const asked: string[] = [];

/** A request as the replies name it: host, path and its query (sorted, no key), `POST` before a login. */
function keyOf(cfg: InternalAxiosRequestConfig): string {
  const url = new URL(cfg.url ?? '');
  const params = new URLSearchParams([...url.searchParams, ...Object.entries(cfg.params ?? {}).map(([k, v]): [string, string] => [k, String(v)])]
    .filter(([k]) => k !== 'api_key').sort(([a], [b]) => a.localeCompare(b)));
  return `${cfg.method === 'post' ? 'POST ' : ''}${url.host}${url.pathname}${params.size ? `?${params}` : ''}`;
}

const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const key = keyOf(cfg);
  asked.push(key);
  const reply = replies[key];
  cfg.adapter = async () => {
    if (reply?.[2]) await new Promise(r => setTimeout(r, reply[2]));
    if (!reply) throw new AxiosError(`refused: no reply for ${key}`, 'ECONNREFUSED', cfg);
    // Status 0: the request's own time ran out, as axios says it (ECONNABORTED)
    if (reply[0] === 0) throw new AxiosError(`timeout of ${cfg.timeout}ms exceeded`, 'ECONNABORTED', cfg);
    if (reply[0] >= 400) throw new AxiosError(`status ${reply[0]}`, 'ERR_BAD_RESPONSE', cfg, undefined, { data: reply[1], status: reply[0], statusText: '', headers: {}, config: cfg });
    return { data: reply[1], status: reply[0], statusText: 'OK', headers: {}, config: cfg };
  };
  return cfg;
});

const saved = configData.searchConfig;
const withKeys = (keys: { tmdb?: boolean; tvdb?: boolean }) => {
  configData.searchConfig = { ...saved, tmdbApiKey: keys.tmdb ? 'test-key' : '', tvdbApiKey: keys.tvdb ? 'test-key' : '' };
};
beforeEach(() => { asked.length = 0; });
after(() => {
  axios.interceptors.request.eject(interceptor);
  configData.searchConfig = saved;
});

const TVDB_LOGIN: Record<string, Reply> = { 'POST api4.thetvdb.com/v4/login': [200, { status: 'success', data: { token: '<token>' } }] };

/** Casualty (tt0096555) and Casualty 1900s, as TMDB and TVDB gave them in the trial. */
const CASUALTY: Record<string, Reply> = {
  ...TVDB_LOGIN,
  'api.themoviedb.org/3/search/tv?include_adult=false&query=Casualty+1900s': [200, { page: 1, results: [
    { id: 19101, name: 'Casualty 1900s', original_name: 'Casualty 1900s', first_air_date: '2008' }], total_results: 1 }],
  'api.themoviedb.org/3/find/tt0096555?external_source=imdb_id': [200, { movie_results: [], tv_results: [{ id: 1021, name: 'Casualty' }] }],
  'api.themoviedb.org/3/tv/1021?append_to_response=alternative_titles%2Ctranslations': [200, {
    id: 1021, name: 'Casualty', original_name: 'Casualty', alternative_titles: { results: [{ title: 'CASUAL+Y' }] },
    translations: { translations: [{ data: { name: 'Baleseti sebészet' } }, { data: { name: 'Hospitalet i Holby' } }] } }],
  'api4.thetvdb.com/v4/search?query=Casualty+1900s&type=series': [200, { status: 'success', data: [
    { tvdb_id: '99341', name: 'Casualty 1900s', translations: { eng: 'Casualty 1900s' }, aliases: ['London Hospital'], year: '2008',
      remote_ids: [{ id: 'tt1078267', sourceName: 'IMDB' }] }] }],
  'api4.thetvdb.com/v4/search/remoteid/tt0096555': [200, { status: 'success', data: [{ series: { id: 71756, name: 'Casualty' } }] }],
  'api4.thetvdb.com/v4/series/71756/extended?meta=translations&short=true': [200, { status: 'success', data: {
    id: 71756, name: 'Casualty', aliases: [{ language: 'dan', name: 'Skadestuen i Holby' }],
    translations: { nameTranslations: [{ language: 'rus', name: 'Катастрофа' }] } } }],
};

const casualty: FlowTitle = { type: 'series', name: 'Casualty', season: 1, episode: 2 };
const casualty1900s = { title: 'Casualty.1900s.S01E02.WEBRip.x264-ION10', size: 668514675, link: 'https://indexer.test/getnzb/c1900s',
  indexerName: 'DrunkenSlug', foundBy: ['id:imdb', 'id:tmdb', 'id:tvdb'] };

test('the list path drops Casualty 1900s under Casualty: TMDB and TVDB both know it as another show', async () => {
  withKeys({ tmdb: true, tvdb: true });
  replies = CASUALTY;
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'series', imdbId: 'tt0096555', season: 1, episode: 2 }, { flow: casualty });
  let kept: any[] = [];
  const logs = await captureLogs(async () => { await rule.lookUp([casualty1900s]); kept = rule.keeps([casualty1900s], { logged: true }); });
  assert.deepEqual(kept, []);
  assert.match(logs, /its name is another title's, "Casualty 1900s" \(TMDB and TVDB\)/);
  assert.ok(!asked.some(k => k.includes('cinemeta')), 'Cinemeta is not asked when a key is set');
});

/** Frozen II (tt4520988) and the odd name "Ii" (2019): TVDB holds a film called "II" from 2019; TMDB is made to give
 *  "II" as a name of Frozen II here (the trial's `Ii.2019.1080p.AMZN.WEB-DL…`; its real names are in a test below). */
const FROZEN: Record<string, Reply> = {
  ...TVDB_LOGIN,
  'api.themoviedb.org/3/search/movie?include_adult=false&query=Ii': [200, { page: 1, results: [], total_results: 0 }],
  'api.themoviedb.org/3/find/tt4520988?external_source=imdb_id': [200, { movie_results: [{ id: 330457, title: 'Frozen II' }], tv_results: [] }],
  'api.themoviedb.org/3/movie/330457?append_to_response=alternative_titles%2Ctranslations': [200, {
    id: 330457, title: 'Frozen II', original_title: 'Frozen II', alternative_titles: { titles: [{ title: 'Frozen 2' }] },
    translations: { translations: [{ data: { title: 'II' } }, { data: { title: 'Die Eiskönigin II' } }] } }],
  'api4.thetvdb.com/v4/search?query=Ii&type=movie': [200, { status: 'success', data: [{ tvdb_id: '310439', name: 'II', year: '2019' }] }],
  'api4.thetvdb.com/v4/search/remoteid/tt4520988': [200, { status: 'success', data: [{ movie: { id: 15062, name: 'Frozen II' } }] }],
  'api4.thetvdb.com/v4/movies/15062/extended?meta=translations&short=true': [200, { status: 'success', data: { id: 15062, name: 'Frozen II', aliases: [] } }],
};

const frozenII: FlowTitle = { type: 'movie', name: 'Frozen II', year: '2019' };
const ii = { title: 'Ii.2019.1080p.AMZN.WEB-DL.DD+2.0.H.264-playWEB', size: 4294967296, link: 'https://indexer.test/getnzb/ii',
  indexerName: 'NinjaCentral', foundBy: ['id:imdb'] };

test('a name one service gives for the title asked for is kept, though another says it is another film', async () => {
  withKeys({ tmdb: true, tvdb: true });
  replies = FROZEN;
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'movie', imdbId: 'tt4520988' }, { flow: frozenII });
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp([ii]); kept = rule.keeps([ii]); });
  assert.deepEqual(kept.map(r => [r.flow, r.proof]), [['sure', 'name lookup']]);
  assert.match(kept[0].flowWhy, /^TMDB gives its name, "Ii", for the title/);
});

test('with no TMDB or TVDB key only Cinemeta is asked, and a name it does not place stays unsure', async () => {
  withKeys({});
  replies = {
    'v3-cinemeta.strem.io/catalog/series/top/search=Casualty%201900s.json': [200, { metas: [{ id: 'tt1332150', imdb_id: 'tt1332150', name: 'Casualty 1909', releaseInfo: '2009' }] }],
    'v3-cinemeta.strem.io/meta/series/tt0096555.json': [200, { meta: { id: 'tt0096555', name: 'Casualty' } }],
  };
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'series', imdbId: 'tt0096555', season: 1, episode: 2 }, { flow: casualty });
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp([casualty1900s]); kept = rule.keeps([casualty1900s]); });
  assert.deepEqual(kept.map(r => [r.flow, r.nameCheck]), [['maybe', 'unsure']]);
  assert.deepEqual([...new Set(asked.map(k => k.split('/')[0]))], ['v3-cinemeta.strem.io']);
});

test("a name in another script is the asked title's only when it is one of its names, not because both lose every letter", async () => {
  withKeys({ tmdb: true, tvdb: true });
  replies = { ...CASUALTY,
    'api.themoviedb.org/3/search/tv?include_adult=false&query=%D0%A5%D0%B8%D1%80%D1%83%D1%80%D0%B3%D0%B8': [200, { page: 1, results: [], total_results: 0 }],
    'api4.thetvdb.com/v4/search?query=%D0%A5%D0%B8%D1%80%D1%83%D1%80%D0%B3%D0%B8&type=series': [200, { status: 'success', data: [] }] };
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'series', imdbId: 'tt0096555', season: 1, episode: 2 }, { flow: casualty });
  const other = { ...casualty1900s, title: 'Хирурги.S01E02.WEBRip.x264-ION10', link: 'https://indexer.test/getnzb/x' };
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp([other]); kept = rule.keeps([other]); });
  assert.deepEqual(kept.map(r => [r.flow, r.nameCheck]), [['maybe', 'unsure']], kept.map(r => r.flowWhy).join());
});

/** Zero A.D.: The Birth of Christ (tt34491649) and the odd name "A D" (2026), from a live check. TMDB's names of it here
 *  are some of those its public page lists, the Korean one among them; the replies to the searches for "A D" were not captured. */
const ZERO_AD: Record<string, Reply> = {
  ...TVDB_LOGIN,
  'api.themoviedb.org/3/search/movie?include_adult=false&query=A+D': [200, { page: 1, results: [], total_results: 0 }],
  'api.themoviedb.org/3/find/tt34491649?external_source=imdb_id': [200, { movie_results: [{ id: 1408207, title: 'Zero A.D.: The Birth of Christ' }], tv_results: [] }],
  'api.themoviedb.org/3/movie/1408207?append_to_response=alternative_titles%2Ctranslations': [200, {
    id: 1408207, title: 'Zero A.D.: The Birth of Christ', original_title: 'Zero A.D.: The Birth of Christ',
    alternative_titles: { titles: [{ title: 'Bethlehem' }, { title: 'Zero A.D.' }, { title: 'Zero D.C.' }] },
    translations: { translations: [{ data: { title: '제로 A.D.: 새로운 시대' } }, { data: { title: '西元0年' } }, { data: { title: 'Année Zéro' } }] } }],
  'api4.thetvdb.com/v4/search?query=A+D&type=movie': [200, { status: 'success', data: [] }],
  'api4.thetvdb.com/v4/search/remoteid/tt34491649': [200, { status: 'success', data: [] }],
};

const zeroAD: FlowTitle = { type: 'movie', name: 'Zero A.D.: The Birth of Christ', year: '2026' };
const onlyAD = { title: 'A.D.2026.1080p.VOSTFR.CAM.x264-FS', size: 6356759268, link: 'https://indexer.test/getnzb/ad',
  indexerName: 'NinjaCentral', foundBy: ['id:imdb'] };
const wholeName = { title: 'zero.a.d.the.birth.of.christ.2026.1080p.cam.x264-fs', size: 4299953000, link: 'https://indexer.test/getnzb/zero',
  indexerName: 'NZBGeek', foundBy: ['id:imdb', 'name:main'] };

test('the Latin letters left of a name in another script are not that name: "A.D." is no name of Zero A.D.', async () => {
  withKeys({ tmdb: true, tvdb: true });
  replies = ZERO_AD;
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'movie', imdbId: 'tt34491649' }, { flow: zeroAD });
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp([onlyAD, wholeName]); kept = rule.keeps([onlyAD, wholeName]); });
  const ad = kept.find(r => r.title === onlyAD.title);
  assert.deepEqual([ad.flow, ad.nameCheck], ['maybe', 'unsure'], ad.flowWhy);
  // So the Source that is sure by its name and year is played first, though the odd one is bigger
  assert.deepEqual(sureFirst(kept).map(r => r.title), [wholeName.title, onlyAD.title]);
});

test("another title's name in another script does not drop a Source that only has its Latin letters", async () => {
  withKeys({ tmdb: true, tvdb: true });
  // An invented other film: no real one is recorded
  replies = { ...ZERO_AD, 'api.themoviedb.org/3/search/movie?include_adult=false&query=A+D': [200, { page: 1, results: [
    { id: 1, title: '서기 A.D.', original_title: '서기 A.D.', release_date: '2026-01-01' }], total_results: 1 }],
  'api.themoviedb.org/3/movie/1408207?append_to_response=alternative_titles%2Ctranslations': [200, { id: 1408207, title: 'Zero A.D.: The Birth of Christ' }] };
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'movie', imdbId: 'tt34491649' }, { flow: zeroAD }, { names: serviceNameLookup() });
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp([onlyAD]); kept = rule.keeps([onlyAD]); });
  assert.deepEqual(kept.map(r => [r.flow, r.nameCheck]), [['maybe', 'unsure']]);
});

/** Frozen II again, with the names the trial recorded: no service gives "II" alone, only names in another script that end in it. */
test("a name that is only the Latin letters left of the asked title's name is neither sure nor dropped as another title's", async () => {
  withKeys({ tmdb: true, tvdb: true });
  replies = { ...FROZEN, 'api.themoviedb.org/3/movie/330457?append_to_response=alternative_titles%2Ctranslations': [200, {
    id: 330457, title: 'Frozen II', original_title: 'Frozen II', alternative_titles: { titles: [{ title: 'Frozen 2' }] },
    translations: { translations: [{ data: { title: '겨울왕국 II' } }, { data: { title: 'Замръзналото кралство II' } }] } }] };
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'movie', imdbId: 'tt4520988' }, { flow: frozenII }, { names: serviceNameLookup() });
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp([ii]); kept = rule.keeps([ii]); });
  assert.deepEqual(kept.map(r => [r.flow, r.nameCheck]), [['maybe', 'unsure']]);
});

// Invented names: no release with a name in two scripts is recorded among the odd names. The second film has the
// release's very name; the first one's differs only in a sound mark, which the comparison leaves out.
test("a release named in two scripts is not dropped while its Latin letters are the asked title's name", async () => {
  withKeys({ tmdb: true, tvdb: true });
  const query = new URLSearchParams({ query: 'Elsa ガス' });
  for (const other of ['Elsa カス', 'Elsa ガス']) {
    replies = { ...FROZEN,
      [`api.themoviedb.org/3/search/movie?include_adult=false&${query}`]: [200, { page: 1, results: [
        { id: 2, title: other, original_title: other, release_date: '2019-01-01' }], total_results: 1 }],
      'api.themoviedb.org/3/movie/330457?append_to_response=alternative_titles%2Ctranslations': [200, {
        id: 330457, title: 'Frozen II', original_title: 'Frozen II', alternative_titles: { titles: [{ title: 'Elsa' }] } }],
      [`api4.thetvdb.com/v4/search?${query}&type=movie`]: [200, { status: 'success', data: [] }] };
    const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'movie', imdbId: 'tt4520988' }, { flow: frozenII }, { names: serviceNameLookup() });
    const twoScripts = { ...ii, title: 'Elsa.ガス.2019.1080p.WEB.H264-GRP' };
    let kept: any[] = [];
    await captureLogs(async () => { await rule.lookUp([twoScripts]); kept = rule.keeps([twoScripts]); });
    assert.deepEqual(kept.map(r => [r.flow, r.nameCheck]), [['maybe', 'unsure']], other);
  }
});

test("a name's answer is remembered: the title's next list asks no service again", async () => {
  withKeys({ tmdb: true, tvdb: true });
  replies = CASUALTY;
  const listOf = () => listRuleForTitle({ manifestKey: 'unit-test', type: 'series', imdbId: 'tt0096555', season: 1, episode: 2 }, { flow: casualty }).rule;
  const again = { ...casualty1900s, title: 'Casualty.1900s.S01E02.720p.WEBRip.x264-ION10', link: 'https://indexer.test/getnzb/c1900s-720' };
  await captureLogs(async () => { await listOf().lookUp([casualty1900s]); });
  asked.length = 0;
  let kept: any[] = [];
  await captureLogs(async () => { const rule = listOf(); await rule.lookUp([again]); kept = rule.keeps([again]); });
  assert.deepEqual(asked, []);
  assert.deepEqual(kept, []);
});

test("with both keys, a service that fails leaves the other's \"another\" unsure: not both answered", async () => {
  withKeys({ tmdb: true, tvdb: true });
  const name = 'Casualty 1910s'; // a name no other test asked, so nothing is remembered for it
  replies = { ...CASUALTY,
    'api.themoviedb.org/3/search/tv?include_adult=false&query=Casualty+1910s': [200, { page: 1, results: [
      { id: 19101, name: 'Casualty 1910s', original_name: 'Casualty 1910s', first_air_date: '2008' }] }],
    'api4.thetvdb.com/v4/search?query=Casualty+1910s&type=series': [500, { status: 'failure' }] };
  const names = serviceNameLookup(); // its own: TVDB down here leaves the other tests' lookup alone
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'series', imdbId: 'tt0096555', season: 1, episode: 2 }, { flow: casualty }, { names });
  const odd = { ...casualty1900s, title: `${name.replace(/ /g, '.')}.S01E02.WEBRip.x264-ION10`, link: 'https://indexer.test/getnzb/c1910s' };
  let kept: any[] = [];
  const logs = await captureLogs(async () => { await rule.lookUp([odd]); kept = rule.keeps([odd], { logged: true }); });
  assert.deepEqual(kept.map(r => [r.flow, r.nameCheck]), [['maybe', 'unsure']], 'kept, unsure: marked and tried last');
  assert.match(logs, /TVDB left out for 60 s \(no answer for "Casualty 1910s"/);
});

test("when a service finds the asked title but not its record of names, its answer still counts, by the title's ID", async () => {
  withKeys({ tvdb: true });
  const name = 'Casualty 1920s'; // a name and a title (tt0096556) no other test asked, so nothing is remembered for them
  replies = { ...TVDB_LOGIN,
    'api4.thetvdb.com/v4/search?query=Casualty+1920s&type=series': [200, { status: 'success', data: [
      { tvdb_id: '99342', name, translations: { eng: name }, aliases: [], year: '2010' }] }],
    'api4.thetvdb.com/v4/search/remoteid/tt0096556': [200, { status: 'success', data: [{ series: { id: 71757, name: 'Casualty' } }] }],
    'api4.thetvdb.com/v4/series/71757/extended?meta=translations&short=true': [500, { status: 'failure' }] };
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'series', imdbId: 'tt0096556', season: 1, episode: 2 }, { flow: casualty });
  const odd = { ...casualty1900s, title: 'Casualty.1920s.S01E02.WEBRip.x264-ION10', link: 'https://indexer.test/getnzb/c1920s' };
  let kept: any[] = [];
  const logs = await captureLogs(async () => { await rule.lookUp([odd]); kept = rule.keeps([odd], { logged: true }); });
  assert.deepEqual(kept, [], logs);
  assert.match(logs, /another title's, "Casualty 1920s" \(TVDB\)/);
});

test("a service that cannot place the title asked for never calls a name another title's: the Source stays unsure", async () => {
  withKeys({ tmdb: true });
  // TMDB finds nothing under the asked IMDb id, and its search for the release's name finds a show of exactly that
  // name: the asked show itself, under its original name, which the title lookup did not give.
  replies = {
    'api.themoviedb.org/3/find/tt0096558?external_source=imdb_id': [200, { movie_results: [], tv_results: [] }],
    'api.themoviedb.org/3/search/tv?include_adult=false&query=Holby+Notaufnahme': [200, { page: 1, results: [
      { id: 1021, name: 'Casualty', original_name: 'Holby Notaufnahme', first_air_date: '1986' }] }],
  };
  const { rule } = listRuleForTitle({ manifestKey: 'unit-test', type: 'series', imdbId: 'tt0096558', season: 1, episode: 2 }, { flow: casualty });
  const odd = { ...casualty1900s, title: 'Holby.Notaufnahme.S01E02.German.WEBRip.x264-ION10', link: 'https://indexer.test/getnzb/holby' };
  let kept: any[] = [];
  await captureLogs(async () => { await rule.lookUp([odd]); kept = rule.keeps([odd]); });
  assert.deepEqual(kept.map(r => [r.flow, r.nameCheck]), [['maybe', 'unsure']]);
});

// --------------------------------------------------------------------------- the rules on two services

/** An odd name's query under Casualty (tt0096555), as the list asks it. */
const casualtyQuery = (name: string): NameQuery => ({ name, kind: 'series', asked: { imdbId: 'tt0096555', names: ['Casualty'] } });
/** TMDB's and TVDB's searches for `name`: each finds `hits` (none: "can't tell"), after `ms` when given. */
function searches(name: string, { tmdb = [] as unknown[], tvdb = [] as unknown[], tmdbMs = 0, tvdbMs = 0 } = {}): Record<string, Reply> {
  const q = encodeURIComponent(name).replace(/%20/g, '+');
  return {
    [`api.themoviedb.org/3/search/tv?include_adult=false&query=${q}`]: [200, { page: 1, results: tmdb }, tmdbMs],
    [`api4.thetvdb.com/v4/search?query=${q}&type=series`]: [200, { status: 'success', data: tvdb }, tvdbMs],
  };
}
const tmdbShow = (name: string) => ({ id: 19102, name, original_name: name, first_air_date: '2008' });
const tvdbShow = (name: string) => ({ tvdb_id: '99343', name, translations: { eng: name }, aliases: [], year: '2008' });
const tvdbAsked = (name: string) => ({ tvdb_id: '71756', name: 'Casualty', translations: { eng: 'Casualty', deu: name }, aliases: [], year: '1986' });

test('the first service that gives the name for the asked title settles it at once, without waiting for the other', async () => {
  withKeys({ tmdb: true, tvdb: true });
  const name = 'Casualty Notaufnahme';
  replies = { ...CASUALTY, ...searches(name, { tvdb: [tvdbAsked(name)], tmdbMs: 1500 }) };
  const names = serviceNameLookup();
  const started = Date.now();
  const answer = await names.lookUp(casualtyQuery(name));
  assert.deepEqual(answer, { verdict: 'asked', name, service: 'TVDB' });
  assert.ok(Date.now() - started < 1000, `settled in ${Date.now() - started} ms, not after TMDB's 1.5 s`);
});

test("after \"can't tell\" the other service is waited for up to the title's cap, not only its own wait", async () => {
  withKeys({ tmdb: true, tvdb: true });
  const name = 'Casualty 1930s';
  replies = { ...CASUALTY, ...searches(name, { tvdb: [tvdbShow(name)], tvdbMs: 2200 }) };
  const names = serviceNameLookup({ capMs: 3000 }); // TMDB can't tell at once; TVDB says "another" after 2.2 s
  assert.deepEqual(await names.lookUp(casualtyQuery(name)), { verdict: 'another', other: name, service: 'TVDB' });
});

test('after "another" the other service is waited for 1.8 s only: no answer in it leaves the name unsure', async () => {
  withKeys({ tmdb: true, tvdb: true });
  const name = 'Casualty 1940s';
  replies = { ...CASUALTY, ...searches(name, { tmdb: [tmdbShow(name)], tvdb: [tvdbShow(name)], tvdbMs: 2200 }) };
  const names = serviceNameLookup({ capMs: 3000 }); // TMDB says "another" at once; TVDB answers after 2.2 s
  assert.deepEqual(await names.lookUp(casualtyQuery(name)), { verdict: 'unsure' });
});

test("with one key only, that service's \"another\" stands", async () => {
  withKeys({ tmdb: true });
  const name = 'Casualty 1950s';
  replies = { ...CASUALTY, ...searches(name, { tmdb: [tmdbShow(name)] }) };
  assert.deepEqual(await serviceNameLookup().lookUp(casualtyQuery(name)), { verdict: 'another', other: name, service: 'TMDB' });
});

test('a service whose request fails is down for a minute: neither asked nor waited for, then asked again', async () => {
  withKeys({ tmdb: true, tvdb: true });
  let clock = 1_000_000;
  const names = serviceNameLookup({ now: () => clock });
  replies = { ...CASUALTY, ...searches('Casualty 1960s', { tmdb: [tmdbShow('Casualty 1960s')] }),
    'api4.thetvdb.com/v4/search?query=Casualty+1960s&type=series': [500, { status: 'failure' }],
    ...searches('Casualty 1970s', { tmdb: [tmdbShow('Casualty 1970s')], tvdb: [tvdbShow('Casualty 1970s')] }) };
  await captureLogs(() => names.lookUp(casualtyQuery('Casualty 1960s')));
  asked.length = 0;
  let answer = await names.lookUp(casualtyQuery('Casualty 1970s'));
  assert.ok(!asked.some(k => k.includes('thetvdb.com/v4/search?query=Casualty+1970s')), 'TVDB is not asked while down');
  assert.deepEqual(answer, { verdict: 'unsure' }, 'TMDB alone cannot drop it');
  clock += 61_000;
  answer = await names.lookUp(casualtyQuery('Casualty 1970s'));
  assert.ok(asked.some(k => k.includes('thetvdb.com/v4/search?query=Casualty+1970s')), 'asked again after the minute');
  assert.deepEqual(answer, { verdict: 'another', other: 'Casualty 1970s', service: 'TMDB and TVDB' });
});

test('a service with no answer in its wait 3 times in a row is down; its late answer is still remembered', async () => {
  withKeys({ tmdb: true, tvdb: true });
  let clock = 2_000_000;
  const names = serviceNameLookup({ capMs: 300, now: () => clock });
  const slowNames = ['Casualty 1980s', 'Casualty 1990s', 'Casualty 2000s'];
  replies = { ...CASUALTY, ...Object.assign({}, ...slowNames.map(n => searches(n, { tvdb: [tvdbShow(n)], tvdbMs: 600 }))),
    ...searches('Casualty 2010s', { tvdb: [tvdbShow('Casualty 2010s')] }) };
  await captureLogs(async () => { for (const n of slowNames) assert.deepEqual(await names.lookUp(casualtyQuery(n)), { verdict: 'unsure' }); });
  asked.length = 0;
  await names.lookUp(casualtyQuery('Casualty 2010s'));
  assert.ok(!asked.some(k => k.includes('thetvdb.com/v4/search?query=Casualty+2010s')), 'TVDB is down after 3 slow answers');
  await new Promise(r => setTimeout(r, 700)); // the slow answers come in meanwhile
  clock += 61_000;
  asked.length = 0;
  assert.deepEqual(await names.lookUp(casualtyQuery('Casualty 1980s')), { verdict: 'another', other: 'Casualty 1980s', service: 'TVDB' },
    "TMDB can't tell and TVDB's remembered answer is another: both answered, neither gave it for the title");
  assert.ok(!asked.some(k => k.includes('thetvdb.com/v4/search?query=Casualty+1980s')), 'its late answer was remembered, not asked again');
});

test("a request whose time runs out is a slow answer, not a failure: the service is not left out at once", async () => {
  withKeys({ tmdb: true, tvdb: true });
  const names = serviceNameLookup();
  replies = { ...CASUALTY, ...searches('Casualty 2020s', { tmdb: [tmdbShow('Casualty 2020s')] }),
    'api4.thetvdb.com/v4/search?query=Casualty+2020s&type=series': [0, null],
    ...searches('Casualty 2030s', { tmdb: [tmdbShow('Casualty 2030s')], tvdb: [tvdbShow('Casualty 2030s')] }) };
  await captureLogs(() => names.lookUp(casualtyQuery('Casualty 2020s')));
  asked.length = 0;
  const answer = await names.lookUp(casualtyQuery('Casualty 2030s'));
  assert.ok(asked.some(k => k.includes('thetvdb.com/v4/search?query=Casualty+2030s')), 'TVDB is still asked');
  assert.deepEqual(answer, { verdict: 'another', other: 'Casualty 2030s', service: 'TMDB and TVDB' });
});
