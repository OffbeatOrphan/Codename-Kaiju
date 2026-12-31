// Survey as a harness over the ordinary search:
// - Survey on: one indexer at a time (Main in settings order, then Backups in order), one search at a time within each
//   (ID searches first, further pages stopped once sure), stopping at the first sure Source, saving no list, no 503 for
//   searches held back, and 503 (AskAgainLater, with Retry-After when known) when nothing sure came and an indexer could
//   not be asked.
// - Survey off: same steps, concurrent searches, pagination and list caching as before.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/survey-steps.test.ts
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { until } from './stand-in-reactor.ts';

const redirected = redirectConfigDir('ck-survey-steps-');
const LAPTOP = 'laptop-key';
fs.writeFileSync(path.join(redirected.tmpDir, 'users.json'), JSON.stringify({
  version: 1,
  users: [{ id: 'one', name: 'One', createdAt: '2026-11-01T00:00:00.000Z', manifests: [{ id: LAPTOP, name: 'Laptop', createdAt: '2026-11-01T00:00:00.000Z' }] }],
}));

const { configData } = await import('../../src/config/index.ts');
const { clearSearchCache, searchCacheCount, streamsFor } = await import('../../src/addon/index.ts');
const { AskAgainLater, addonRouter } = await import('../../src/addon/addonRouter.ts');
const { forgetIndexerState } = await import('../../src/indexers/state.ts');
const { cooldown } = await import('../../src/indexers/cooldown.ts');
const { playedFrom, rememberedWay } = await import('../../src/play/searchMemory.ts');
const { indexerSearch } = await import('../../src/addon/searchOrchestrator.ts');
const { listRuleOf } = await import('./list-rule-of.ts');
const { requestContext } = await import('../../src/requestContext.ts');

const servers: http.Server[] = [];
type AskRec = { kind: 'imdb' | 'tmdb' | 'text' | 'yearless'; film: string; offset: number };
async function indexer(name: string, {
  caps = { version: 2, movieSearchParams: ['q', 'imdbid', 'tmdbid'], tvSearchParams: ['q', 'imdbid'] },
  pagination, maxPages, backup, backupLevel,
}: { caps?: object; pagination?: boolean; maxPages?: number; backup?: boolean; backupLevel?: number } = {}) {
  const asked: AskRec[] = [];
  const held: (() => void)[] = [];
  const its = {
    name, asked, open: 0, mostOpen: 0, holding: false, held,
    release() { held.shift()?.(); },
    releaseAll() { its.holding = false; while (held.length) held.shift()!(); },
    /** Which search kinds answer with a sure Source; empty means none. */
    sureOn: new Set<string>(['imdb', 'tmdb', 'text']),
    /** Total items claimed on page 1 when `pagination` is on. */
    pagedTotal: 0,
    /** Page offset (0, 1, ...) that holds the sure Source when `pagedTotal > 0`. */
    sureAtOffset: 0,
    status: 200, retryAfter: '', entry: {} as object,
  };
  const server = http.createServer(async (req, res) => {
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    const offset = Number(q.get('offset') ?? '0');
    const imdb = q.get('imdbid'), tmdb = q.get('tmdbid'), text = q.get('q') ?? '';
    const kind: AskRec['kind'] = imdb ? 'imdb' : tmdb ? 'tmdb' : /\b2020\b/.test(text) ? 'text' : 'yearless';
    const film = imdb ? imdb.slice(-4) : tmdb ? tmdb.slice(-4) : (/Film (\d+)/.exec(text)?.[1] ?? '?');
    asked.push({ kind, film, offset });
    its.mostOpen = Math.max(its.mostOpen, ++its.open);
    if (its.holding) await new Promise<void>(r => held.push(r));
    its.open--;
    if (its.status !== 200) {
      res.writeHead(its.status, its.retryAfter ? { 'Retry-After': its.retryAfter } : undefined).end();
      return;
    }
    const sure = its.sureOn.has(kind) && (its.pagedTotal === 0 || offset === its.sureAtOffset);
    const total = its.pagedTotal > 0 && kind === 'imdb' ? its.pagedTotal : sure ? 1 : 0;
    const item = sure
      ? `<item><title>Synthetic.Film.${film}.2020.1080p.WEB.H264-${name.toUpperCase()}${offset}</title><guid>${name}${film}${offset}</guid><link>http://127.0.0.1/${name}/${film}-${offset}.nzb</link>`
        + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="8000000000"/></item>`
      : its.pagedTotal > 0 && kind === 'imdb' && offset < its.pagedTotal
        ? `<item><title>Unrelated.Junk.${offset}.1999.1080p.WEB.H264-NOPE</title><guid>${name}junk${offset}</guid><link>http://127.0.0.1/${name}/junk-${offset}.nzb</link>`
          + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="8000000000"/></item>`
        : '';
    res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="${offset}" total="${total}"/>${item}</channel></rss>`);
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  its.entry = {
    name, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/api`, apiKey: 'k', enabled: true, local: true, caps,
    ...(pagination !== undefined ? { pagination } : {}), ...(maxPages !== undefined ? { maxPages } : {}),
    ...(backup !== undefined ? { backup } : {}), ...(backupLevel !== undefined ? { backupLevel } : {}),
  };
  return its;
}

const lookups = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1') return cfg;
  const id = /tt\d+/.exec(url.pathname)?.[0];
  if (id && url.host === 'v3-cinemeta.strem.io') {
    cfg.adapter = async () => ({
      data: { meta: { id, imdb_id: id, type: 'movie', name: `Synthetic Film ${id.slice(-4)}`, year: '2020', releaseInfo: '2020' } },
      status: 200, statusText: 'OK', headers: {}, config: cfg,
    });
  } else if (id && url.host === 'api.themoviedb.org' && url.pathname.startsWith('/3/find/')) {
    const n = Number(id.slice(-4));
    cfg.adapter = async () => ({
      data: { movie_results: [{ id: 500000 + n, title: `Synthetic Film ${id.slice(-4)}`, release_date: '2020-01-01', original_language: 'en' }], tv_results: [] },
      status: 200, statusText: 'OK', headers: {}, config: cfg,
    });
  } else {
    cfg.adapter = async () => ({ data: {}, status: 404, statusText: 'Not Found', headers: {}, config: cfg });
  }
  return cfg;
});

const saved = { ...configData };
beforeEach(() => {
  clearSearchCache();
  for (const name of ['MainA', 'MainB', 'Spare', 'Paged']) forgetIndexerState(name);
  Object.assign(configData, { survey: false, searchConfig: { tmdbApiKey: 'test-tmdb-key' }, devDiagnostics: false, play: { ...saved.play, whenToResolve: 'on-tile-selection' } });
});
after(() => {
  axios.interceptors.request.eject(lookups);
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  Object.assign(configData, saved);
  redirected.restore();
});

let films = 2000;
const newFilm = () => { const n = String(++films); return { n, id: `tt880${n}` }; };
const ask = (id: string) => requestContext.run({ baseUrl: 'http://127.0.0.1:7000', pathPrefix: '', manifestKey: LAPTOP }, () => streamsFor('movie', id));

test('Survey on: sure in 1st search = 1 request, in 3rd = 3 (IDs first, one at a time); nothing sure walks all of 1st then 2nd; no 503 for held back', async () => {
  const [a, b, c] = await Promise.all([indexer('MainA'), indexer('MainB'), indexer('Spare', { backup: true })]);
  configData.indexers = [c.entry, a.entry, b.entry] as never;
  configData.survey = true;

  // Sure in first search (imdb): 1 request total, others unasked, no 503, list unsaved.
  const f1 = newFilm();
  assert.ok((await ask(f1.id)).streams.length > 0);
  assert.equal(searchCacheCount().titles, 0);
  assert.deepEqual(a.asked.map(r => r.kind), ['imdb']);
  assert.equal(a.mostOpen, 1);
  assert.deepEqual([b.asked, c.asked], [[], []]);

  // Sure in third search (text, after imdb + tmdb miss): hold each response to prove only 1 is in flight at a time, IDs first.
  a.asked.length = 0; a.mostOpen = 0;
  a.sureOn = new Set(['text']);
  a.holding = true;
  const f2 = newFilm();
  const pending = ask(f2.id);
  for (const expected of [1, 2, 3]) {
    await until(() => a.held.length === 1, `search ${expected} arrives`);
    assert.equal(a.asked.length, expected);
    assert.equal(a.open, 1);
    a.release();
  }
  a.holding = false;
  assert.ok((await pending).streams.length > 0);
  assert.deepEqual(a.asked.map(r => r.kind), ['imdb', 'tmdb', 'text']);
  assert.equal(a.mostOpen, 1);
  assert.deepEqual([b.asked, c.asked], [[], []]);

  // Nothing sure on MainA: all of MainA's searches (imdb, tmdb, text, yearless) one at a time, then MainB's 1st.
  a.asked.length = 0; a.mostOpen = 0;
  a.sureOn = new Set();
  const f3 = newFilm();
  assert.ok((await ask(f3.id)).streams.length > 0);
  assert.deepEqual(a.asked.map(r => r.kind), ['imdb', 'tmdb', 'text', 'yearless']);
  assert.equal(a.mostOpen, 1);
  assert.deepEqual(b.asked.map(r => r.kind), ['imdb']);
  assert.equal(b.mostOpen, 1);
  assert.deepEqual(c.asked, []);
});

test('Survey on: further pages stop as soon as a page holds a sure Source; Survey off fetches them and asks searches at once', async () => {
  const p = await indexer('Paged', { pagination: true, maxPages: 2 });
  p.pagedTotal = 3;
  p.sureOn = new Set(['imdb']);
  configData.indexers = [p.entry] as never;

  // Survey on, sure on page 1 (offset 0): 1 request only, no page 2, no tmdb/text, no 503.
  configData.survey = true;
  p.sureAtOffset = 0;
  assert.ok((await ask(newFilm().id)).streams.length > 0);
  assert.deepEqual(p.asked.map(r => `${r.kind}@${r.offset}`), ['imdb@0']);

  // Survey on, sure on page 2 (offset 1): 2 requests only, no page 3, no tmdb/text.
  p.asked.length = 0;
  p.sureAtOffset = 1;
  assert.ok((await ask(newFilm().id)).streams.length > 0);
  assert.deepEqual(p.asked.map(r => `${r.kind}@${r.offset}`), ['imdb@0', 'imdb@1']);

  // Survey off: asks imdb, tmdb and text at once, and fetches all pages; list saved.
  configData.survey = false;
  p.asked.length = 0; p.mostOpen = 0; p.sureAtOffset = 0; p.holding = true;
  const f3 = newFilm();
  const opened = ask(f3.id);
  await until(() => p.open >= 2, 'Survey off sends searches at once');
  p.releaseAll();
  assert.ok((await opened).streams.length > 0);
  await until(() => p.asked.length === 5, 'Survey off fetches every search and page');
  assert.ok(p.mostOpen >= 2, `Survey off sends searches at once (mostOpen=${p.mostOpen})`);
  assert.deepEqual(p.asked.filter(r => r.kind === 'imdb').map(r => r.offset), [0, 1, 2], 'Survey off fetches every page');
  assert.ok(p.asked.some(r => r.kind === 'tmdb') && p.asked.some(r => r.kind === 'text'));
  assert.equal(searchCacheCount().titles, 1);
});

test('Survey on: an indexer that could not be asked goes on to the next; 503 with Retry-After only when none has a sure Source', async () => {
  const [a, b] = await Promise.all([indexer('MainA'), indexer('Spare', { backup: true })]);
  a.status = 429;
  a.retryAfter = '120';
  configData.indexers = [a.entry, b.entry] as never;
  configData.survey = true;

  const found = newFilm();
  assert.ok((await ask(found.id)).streams.length > 0);
  assert.deepEqual(b.asked.map(r => r.kind), ['imdb']);

  b.sureOn = new Set();
  const missing = newFilm();
  await assert.rejects(ask(missing.id), (e: unknown) => e instanceof AskAgainLater && typeof e.retryAfterS === 'number' && e.retryAfterS >= 60 && e.retryAfterS <= 120);

  // Even when a longer user-set download limit rests alongside the search rest, Survey's Retry-After still reports the search wait.
  cooldown.rest('MainA', { kind: 'grab', until: Date.now() + 20 * 3600_000, why: 'Your limit of 10 downloads a day is reached' });
  await assert.rejects(ask(newFilm().id), (e: unknown) => e instanceof AskAgainLater && typeof e.retryAfterS === 'number' && e.retryAfterS >= 60 && e.retryAfterS <= 120);

  // Reach the HTTP caller through addonRouter: 503 with Retry-After and JSON error body.
  const app = express();
  app.use(`/${LAPTOP}`, addonRouter({
    manifest: () => ({ id: 'test' }),
    streams: (type, id) => requestContext.run({ baseUrl: 'http://127.0.0.1:7000', pathPrefix: '', manifestKey: LAPTOP }, () => streamsFor(type, id)),
  }));
  const routerServer = http.createServer(app);
  await new Promise<void>(r => routerServer.listen(0, '127.0.0.1', () => r()));
  try {
    const port = (routerServer.address() as AddressInfo).port;
    const withRetry = await fetch(`http://127.0.0.1:${port}/${LAPTOP}/stream/movie/${newFilm().id}.json`);
    assert.equal(withRetry.status, 503);
    const retryAfter = Number(withRetry.headers.get('retry-after'));
    assert.ok(retryAfter >= 60 && retryAfter <= 120, `expected Retry-After in 60..120, got ${retryAfter}`);
    assert.deepEqual(await withRetry.json(), { err: 'Survey: an indexer could not be asked' });

    // Key refused has no Retry-After header, still answers 503.
    forgetIndexerState('MainA');
    a.status = 401;
    a.retryAfter = '';
    const withoutRetry = await fetch(`http://127.0.0.1:${port}/${LAPTOP}/stream/movie/${newFilm().id}.json`);
    assert.equal(withoutRetry.status, 503);
    assert.equal(withoutRetry.headers.get('retry-after'), null);
    assert.deepEqual(await withoutRetry.json(), { err: 'Survey: an indexer could not be asked' });
  } finally {
    routerServer.closeAllConnections();
    await new Promise<void>(r => routerServer.close(() => r()));
  }
});

test('Survey on: waiting in a Rate-limit line stays on the current indexer instead of fanning out to later ones', async () => {
  const [a, b] = await Promise.all([indexer('MainPaced'), indexer('MainSecond')]);
  a.sureOn = new Set(['tmdb']); // 1st search (imdb) uses burst token & misses; 2nd search (tmdb) waits in line & finds sure
  (a.entry as { rateLimits?: object }).rateLimits = { perMinute: 600 }; // burst=1, refill every 100 ms
  configData.indexers = [a.entry, b.entry] as never;
  configData.survey = true;

  const f = newFilm();
  assert.ok((await ask(f.id)).streams.length > 0);
  assert.deepEqual(a.asked.map(r => r.kind), ['imdb', 'tmdb']);
  assert.equal(a.mostOpen, 1);
  assert.deepEqual(b.asked, [], 'MainSecond must stay unasked while MainPaced waits in its line');
  forgetIndexerState('MainPaced');
});

test('Survey on: stopping early on a later indexer does not wipe Search memory for a show', async () => {
  const showId = 'tt7654321';
  playedFrom(
    { show: showId, type: 'series', flow: { name: 'Main Show', year: '2020', type: 'series', otherNames: ['Alt Quokka'] } },
    { title: 'Alt.Quokka.S02E04.1080p.WEB.H264-GRP', foundBy: ['name:tmdb:season "Alt Quokka"'] },
  );
  assert.equal(rememberedWay(showId)?.name, 'Alt Quokka');

  const askedA: string[] = [];
  const askedB: string[] = [];
  const tvServer = (rec: string[], hitOnImdb: boolean) => http.createServer((req, res) => {
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    const tag = q.get('imdbid') ? 'imdb' : `q:${q.get('q') ?? ''}`;
    rec.push(tag);
    const item = hitOnImdb && q.get('imdbid')
      ? `<item><title>Main.Show.S02E05.1080p.WEB.H264-GRP</title><guid>tv-hit</guid><link>http://127.0.0.1/tv-hit.nzb</link>`
        + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="2000000000"/></item>`
      : '';
    res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="${item ? 1 : 0}"/>${item}</channel></rss>`);
  });
  const sA = tvServer(askedA, false);
  const sB = tvServer(askedB, true);
  servers.push(sA, sB);
  await Promise.all([new Promise<void>(r => sA.listen(0, '127.0.0.1', r)), new Promise<void>(r => sB.listen(0, '127.0.0.1', r))]);
  const tvCaps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'season', 'ep'] };
  configData.indexers = [
    { name: 'TvA', url: `http://127.0.0.1:${(sA.address() as { port: number }).port}/api`, apiKey: 'k', enabled: true, local: true, caps: tvCaps },
    { name: 'TvB', url: `http://127.0.0.1:${(sB.address() as { port: number }).port}/api`, apiKey: 'k', enabled: true, local: true, caps: tvCaps },
  ] as never;
  configData.survey = true;

  const ctx = {
    type: 'series', imdbId: showId, title: 'Main Show', year: '2020', season: 2, episode: 5, isAnime: false,
    remembered: { show: showId, way: rememberedWay(showId)! },
  };
  const found = await indexerSearch(ctx, listRuleOf(ctx));
  assert.ok(found.length > 0);
  assert.ok(askedA.some(t => t.includes('Alt Quokka')), 'TvA asked the remembered way');
  assert.deepEqual(askedB, ['imdb'], 'TvB stopped on imdb before asking Search memory');
  assert.equal(rememberedWay(showId)?.name, 'Alt Quokka', 'Search memory must survive early Survey stop');
});
