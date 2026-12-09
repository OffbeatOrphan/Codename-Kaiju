// A film posted with no year in its name, no IMDb id and in TV > Anime
// (5070) is found. Built from a real failure: DrunkenSlug's recorded answer to the yearless search
// it needed (tests/fixtures/indexer-answers/heavens-drunkenslug.xml:
// the 15 hits of the film, every one in 5070 with no year and no IMDb id, and 10 episodes of the show of the same name).
// Run: npm run test:unit
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { configData } from '../../src/config/index.ts';
import { indexerSearch, type SearchContext } from '../../src/addon/searchOrchestrator.ts';
import { listRuleOf } from './list-rule-of.ts';
import { flowTitleOf, markSources, yearlessFilmMatch } from '../../src/parsers/searchFlow.ts';
import { captureLogs } from './capture-logs.ts';

const RECORDED = fs.readFileSync(new URL('../fixtures/indexer-answers/heavens-drunkenslug.xml', import.meta.url), 'utf8');
const ITEMS = [...RECORDED.matchAll(/<item>[\s\S]*?<\/item>/g)].map(m => m[0]);
const nameOf = (item: string) => /<title>([^<]*)<\/title>/.exec(item)![1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const catOf = (item: string) => /name="category" value="(\d+)"/.exec(item)![1];
const FILM = ITEMS.map(nameOf).filter(n => n.includes('Battle of the Two Emperors'));

const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const rss = (items: string[]) => RECORDED.replace(/<newznab:response[^>]*\/>/, `<newznab:response offset="0" total="${items.length}"/>`)
  .replace(/<item>[\s\S]*<\/item>/, items.join('\n'));
const ERROR = `<?xml version="1.0"?><error code="201" description="Incorrect parameter"/>`;

/** DrunkenSlug as its recorded answer shows it: a name search keeps the hits whose name holds every word of `q`, in the
 *  categories `cat` asks (a parent category, 2000 or 5000, holds its own); an IMDb search finds none (no hit has an
 *  IMDb id). With `everything`, every name search gets every recorded hit, so only Codename: Kaiju's own name filters choose. */
function drunkenSlug(asked: string[], everything = false, items = ITEMS) {
  return http.createServer((req, res) => {
    const p = new URL(req.url ?? '', 'http://x').searchParams;
    const t = p.get('t') ?? '';
    if (t === 'caps') { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end(ERROR); return; }
    asked.push(`${t} ${[...p].filter(([k]) => k !== 'apikey' && k !== 't' && k !== 'extended').map(([k, v]) => `${k}=${v}`).sort().join('&')}`);
    let hits: string[] = [];
    if (t === 'search' && everything) hits = items;
    else if (t === 'search') {
      const q = words(p.get('q') ?? '');
      const cats = (p.get('cat') ?? '').split(',').filter(Boolean);
      hits = items.filter(i => q.every(w => words(nameOf(i)).includes(w))
        && (cats.length === 0 || cats.some(c => c === catOf(i) || (c.endsWith('000') && c[0] === catOf(i)[0]))));
    }
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(rss(hits));
  });
}

const servers: http.Server[] = [];
async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
}
after(() => servers.forEach(s => s.close()));

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  let out: T | undefined;
  await captureLogs(async () => { out = await fn(); });
  return out as T;
}

const saved = { indexers: configData.indexers, searchConfig: configData.searchConfig, devDiagnostics: configData.devDiagnostics };
after(() => Object.assign(configData, saved));
beforeEach(() => {
  configData.searchConfig = {}; // the search switches are fixed; a film's search doesn't ask for packs
  configData.devDiagnostics = false;
});

// The title as the play's search had it (the app's log): TMDB's name, Cinemeta's as the other.
const HEAVENS: SearchContext = {
  type: 'movie', imdbId: 'tt51165610', title: 'Battle Through the Heavens: The Battle of Two Emperors', year: '2026',
  country: 'China', isAnime: false,
  otherNames: { list: [{ name: 'Battle Through the Heavens Movie Duel of the Two Dou Emperors', from: 'cinemeta', ask: 'asked' }], atOnce: false },
};

test('the film posted with no year, no IMDb id and in TV > Anime is found by the movie search', async () => {
  const asked: string[] = [];
  const url = await listen(drunkenSlug(asked));
  configData.indexers = [{ name: 'DrunkenSlug', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];

  const results = await quiet(() => indexerSearch(HEAVENS, listRuleOf(HEAVENS)));

  const found = results.map(r => r.title);
  assert.ok(found.some(n => FILM.includes(n)), `no release of the film was listed; asked: ${asked.join(' | ')}; listed: ${found.join(' | ') || 'none'}`);
  assert.deepEqual(found.filter(n => !FILM.includes(n)), [], 'no episode of the show is listed for the film');
  assert.deepEqual([...new Set(markSources(results, flowTitleOf(HEAVENS)).map(s => s.flow))], ['maybe'], 'a maybe, never sure');
});

test('the film\'s yearless anime-style names are kept by the name filters when the indexer returns them', async () => {
  const asked: string[] = [];
  const url = await listen(drunkenSlug(asked, true));
  configData.indexers = [{ name: 'DrunkenSlug', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];

  const results = await quiet(() => indexerSearch(HEAVENS, listRuleOf(HEAVENS)));

  const found = results.map(r => r.title);
  assert.ok(found.some(n => FILM.includes(n)), `the indexer returned all ${FILM.length} releases of the film and the filters kept none; listed: ${found.join(' | ') || 'none'}`);
  assert.deepEqual(found.filter(n => !FILM.includes(n)), [], 'no episode of the show is listed for the film');
});

// The last search is asked only when the movie search found nothing, once
// per indexer, in 2000,5070 with no year; what only its rule keeps is a maybe, never sure.

const lastAsks = (asked: string[]) => asked.filter(a => a.startsWith('search ') && a.includes('cat=2000,5070'));

test('the last search is one request per indexer, by the main name with no year in 2000,5070, whatever the indexer\'s pagination', async () => {
  const asked: string[] = [];
  const url = await listen(drunkenSlug(asked));
  configData.indexers = [{ name: 'DrunkenSlug', url, apiKey: 'k', enabled: true, pagination: true, maxPages: 3, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];

  const results = await quiet(() => indexerSearch(HEAVENS, listRuleOf(HEAVENS)));

  assert.deepEqual(lastAsks(asked), ['search cat=2000,5070&q=Battle Through the Heavens']);
  assert.equal(asked.length, 4, `the ID search, the name search, the alt-title retry and the last search: ${asked.join(' | ')}`);
  assert.ok(results.length > 0 && results.every(r => FILM.includes(r.title) && r.foundBy?.includes('name:main')));
});

test('the last search is not asked when the movie search found something, nor for an episode', async () => {
  const asked: string[] = [];
  const url = await listen(drunkenSlug(asked));
  configData.indexers = [{ name: 'DrunkenSlug', url, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];

  // An episode none of the recorded hits is: nothing found, and still no last search.
  const show: SearchContext = { type: 'series', imdbId: 'tt0000001', title: 'Battle Through the Heavens', year: '2017', season: 5, episode: 999, isAnime: false };
  await quiet(() => indexerSearch(show, listRuleOf(show)));
  assert.deepEqual(lastAsks(asked), [], `an episode: ${asked.join(' | ')}`);

  // The film with one release posted as a film (year in its name, in Movies > HD): its name search keeps that one.
  asked.length = 0;
  const posted = 'Battle Through the Heavens The Battle of Two Emperors 2026 1080p WEB-DL';
  const asFilm = ITEMS[0].replaceAll(FILM[0], posted).replace('value="5070"', 'value="2040"');
  const withFilm = await listen(drunkenSlug(asked, false, [asFilm, ...ITEMS]));
  configData.indexers = [{ name: 'DrunkenSlug', url: withFilm, apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } }];
  const found = await quiet(() => indexerSearch(HEAVENS, listRuleOf(HEAVENS)));
  assert.deepEqual(found.map(r => r.title), [posted], `the name search found the film: ${asked.join(' | ')}`);
  assert.deepEqual(lastAsks(asked), [], 'a film the movie search found is not searched again');
});

test('a Source only the yearless film rule keeps is a maybe, never sure, even beside a sure Source of its size', () => {
  const title = flowTitleOf(HEAVENS);
  const yearless = { title: FILM[0], size: 2986928113, foundBy: ['name' as const] };
  const twin = { title: 'Battle Through the Heavens The Battle of Two Emperors 2026 1080p WEB-DL', size: 2986928113, foundBy: ['name' as const] };
  const [y, t] = markSources([yearless, twin], title);
  assert.equal(t.flow, 'sure');
  assert.equal(y.flow, 'maybe');
  assert.equal(y.proof, undefined);
  assert.match(y.flowWhy, /yearless film name/);
});

test('the yearless film rule keeps the film\'s yearless anime-style names and nothing of the show or another film', () => {
  const title = flowTitleOf(HEAVENS);
  const fits = (n: string) => yearlessFilmMatch(n, title);
  for (const n of FILM) assert.ok(fits(n).ok, n);
  assert.ok(fits('[Shridhuu] Battle Through the Heavens Movie - Battle of the Two Emperors 2026 [1080p]').ok, 'the film\'s own year');
  for (const [n, why] of [
    ['[Shridhuu] Battle Through the Heavens S05E217 [1080p HEVC HBR + AAC2.0, HiFi, DDP2.0, AAC5.1, DDP5.1]', /episode or season marker \(S05E217\)/],
    ['[FSP] Battle Through The Heavens NF - 219 [4K] [1C0610DA]', /episode or season marker \(- 219\)/],
    ['[Group] Battle Through the Heavens Season 5 [1080p]', /episode or season marker/],
    ['[Group] Battle Through the Heavens Movie - Battle of the Two Emperors 2019 [1080p]', /another year \(2019\)/],
    ['[Group] Battle Through the Heavens Movie - Three Year Promise [1080p]', /a word not in the title's names \(three\)/],
    ['[Group] Soul Land Movie - Battle of the Two Emperors [1080p]', /not beginning with Battle Through the Heavens/],
  ] as [string, RegExp][]) {
    const v = fits(n);
    assert.equal(v.ok, false, n);
    assert.match(v.why, why, n);
  }
  assert.equal(yearlessFilmMatch(FILM[0], { ...title, type: 'series', season: 1, episode: 1 }).ok, false, 'a film\'s rule only');
});
