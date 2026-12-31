// Codename: Kaiju fetches an indexer's caps itself: a Newznab indexer with no caps saved is asked `t=caps` once, in the
// background (a search never waits on it), the caps are kept, and Kaiju Search asks it by every ID they list; until
// then, or after a failed fetch, it is asked by IMDb.
// The caps replies are the captured ones (tests/fixtures/indexer-caps/README.md).
// Run: npm run test:unit
import { test, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { configData, CONFIG_FILE } from '../../src/config/index.ts';
import { indexerSearch, prefetchIndexerCaps, type SearchContext } from '../../src/addon/searchOrchestrator.ts';
import { listRuleOf, withListRule } from './list-rule-of.ts';
import { waysOf } from '../../src/addon/kaijuSearch.ts';
import { setCapsKeeper, CAPS_RETRY_MS } from '../../src/addon/indexerCaps.ts';
import { CAPS_VERSION } from '../../src/config/capsMigration.ts';
import type { IndexerCaps, UsenetIndexer } from '../../src/types.ts';
import { captureLogs } from './capture-logs.ts';
import { clearKeptSearches } from '../../src/indexers/searchCache.ts';
import { line } from '../../src/indexers/line.ts';

const capsFixture = (name: string) => fs.readFileSync(new URL(`../fixtures/indexer-caps/${name}`, import.meta.url), 'utf8');
const DS_CAPS = capsFixture('drunkenslug-caps.xml');
const NINJA_CAPS = capsFixture('ninjacentral-caps.xml');
const WRONG_KEY = capsFixture('drunkenslug-error-wrong-key.xml');
const EMPTY = `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="0"/></channel></rss>`;

interface Asked { t: string; ids: Record<string, string>; episode?: string; cat?: string }

/** A fake Newznab indexer: `t=caps` gets `capsReply` (or no answer at all with 'down': the connection is dropped),
 *  once `capsHeld` settles when given; every search an empty answer at once. `asked` lists every request. */
function fakeIndexer(capsReply: string | 'down', asked: Asked[], capsHeld?: Promise<void>) {
  return http.createServer(async (req, res) => {
    const p = new URL(req.url ?? '', 'http://x').searchParams;
    const t = p.get('t') ?? '';
    asked.push({ t, ids: Object.fromEntries([...p].filter(([k]) => /^(imdb|tmdb|tvdb|tvmaze)id$/.test(k))),
      ...(p.get('season') ? { episode: `S${p.get('season')}E${p.get('ep')}` } : {}), ...(p.get('cat') ? { cat: p.get('cat')! } : {}) });
    if (t === 'caps' && capsHeld) await capsHeld;
    if (t === 'caps' && capsReply === 'down') { req.socket.destroy(); return; }
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end(t === 'caps' ? capsReply : EMPTY);
  });
}

/** Waits for the caps fetches a search started in the background: the startup prefetch shares a fetch in flight. */
const fetched = () => quiet(() => prefetchIndexerCaps());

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

// The keeper's real fetch, with the caps kept in memory only: the default also writes config.json, which a test must not.
let clock = 0;
const kept: string[] = [];
const keepInMemory = (name: string, caps: IndexerCaps) => {
  kept.push(name);
  const i = configData.indexers.find(x => x.name === name);
  if (i) i.caps = caps;
  return true;
};
const saved = { indexers: configData.indexers, searchConfig: configData.searchConfig, devDiagnostics: configData.devDiagnostics };
after(() => Object.assign(configData, saved));
beforeEach(() => {
  configData.searchConfig = {};
  configData.devDiagnostics = false;
  kept.length = 0;
  clock = 0;
  clearKeptSearches();
  setCapsKeeper({ keep: keepInMemory, now: () => clock });
});

const matrix: SearchContext = { type: 'movie', imdbId: 'tt0133093', title: 'The Matrix', year: '1999', isAnime: false };
const indexer = (name: string, url: string, caps?: IndexerCaps): UsenetIndexer => ({ name, url, apiKey: 'k', enabled: true, ...(caps ? { caps } : {}) });

test("a search never waits on a caps fetch: an indexer with unknown caps is asked by IMDb at once, and the caps fetched meanwhile are kept for later searches", async () => {
  // DrunkenSlug's real reply with films searchable by TMDB too, so the ways asked tell fetched caps from unknown ones
  const reply = DS_CAPS.replace('<movie-search available="yes" supportedParams="q,imdbid"/>',
    '<movie-search available="yes" supportedParams="q,imdbid,tmdbid"/>');
  let answerCaps = () => {};
  const held = new Promise<void>(r => { answerCaps = r; });
  const asked: Asked[] = [];
  configData.indexers = [indexer('DrunkenSlug', await listen(fakeIndexer(reply, asked, held)))];
  const withTmdb = { ...matrix, animeResolvedIds: { tmdbId: '603' } };

  await quiet(() => indexerSearch(withTmdb, listRuleOf(withTmdb))); // the caps reply is held: this search must not wait for it
  assert.deepEqual(asked.filter(a => a.t === 'movie').map(a => a.ids), [{ imdbid: '0133093' }], 'asked by IMDb, as with unknown caps');
  assert.deepEqual(asked.filter(a => a.t === 'caps').length, 1, 'the caps fetch was started');
  assert.deepEqual(kept, []);

  answerCaps();
  await fetched();
  assert.deepEqual(kept, ['DrunkenSlug']);
  assert.deepEqual(configData.indexers[0].caps?.movieSearchParams, ['q', 'imdbid', 'tmdbid']);

  asked.length = 0;
  await quiet(() => indexerSearch(withTmdb, listRuleOf(withTmdb)));
  assert.deepEqual(asked.filter(a => a.t === 'movie').map(a => a.ids), [{ tmdbid: '603' }], 'the next search asks by the other ID the kept caps list, and has the answer by IMDb still');
  assert.equal(asked.filter(a => a.t === 'caps').length, 0, 'kept caps are not fetched again');
});

test("the captured caps of both indexers are kept as sent, and give the ID ways each kind of title is asked by", async () => {
  const asked: Asked[] = [];
  configData.indexers = [
    indexer('DrunkenSlug', await listen(fakeIndexer(DS_CAPS, asked))),
    indexer('NinjaCentral', await listen(fakeIndexer(NINJA_CAPS, asked))),
  ];
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  await fetched();

  const [ds, ninja] = configData.indexers;
  assert.deepEqual(ds.caps, { version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid'],
    tvSearchParams: ['q', 'vid', 'tvdbid', 'traktid', 'rid', 'tvmazeid', 'imdbid', 'tmdbid', 'season', 'ep'] });
  assert.deepEqual(ninja.caps, { version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid', 'genre'],
    tvSearchParams: ['q', 'rid', 'tvdbid', 'imdbid', 'tvmazeid', 'season', 'ep'] });
  assert.deepEqual(waysOf('movie', ds.caps), ['imdb', 'text']);
  assert.deepEqual(waysOf('tv', ds.caps), ['imdb', 'tmdb', 'tvdb', 'text']);
  assert.deepEqual(waysOf('movie', ninja.caps), ['imdb', 'text']);
  assert.deepEqual(waysOf('tv', ninja.caps), ['imdb', 'tvdb', 'text']);
});

test("an episode is asked by TMDB when the indexer's TV caps list tmdbid: the show's TMDB id with its season and episode", async () => {
  const asked: Asked[] = [];
  // TV caps with IMDb and TMDB only, so no other ID is asked by
  configData.indexers = [indexer('DrunkenSlug', await listen(fakeIndexer(DS_CAPS, asked)),
    { version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'tmdbid', 'season', 'ep'] })];
  await quiet(() => indexerSearch(...withListRule({ type: 'series', imdbId: 'tt0903747', title: 'Breaking Bad', year: '2008', season: 1,
    episode: 6, isAnime: false, animeResolvedIds: { tmdbTvId: '1396' } })));
  assert.deepEqual(asked.filter(a => a.t === 'tvsearch' && Object.keys(a.ids).length).map(a => [a.ids, a.episode] as const)
    .sort((a, b) => Object.keys(a[0])[0].localeCompare(Object.keys(b[0])[0])), [[{ imdbid: '0903747' }, 'S1E6'], [{ tmdbid: '1396' }, 'S1E6']]);
});

/** The TMDB ids sent with an episode's tvsearch to an indexer whose TV caps list tmdbid. */
async function tmdbIdsAskedFor(episode: SearchContext): Promise<string[]> {
  const seen: string[] = [];
  const answer = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const p = new URL(req.url ?? '', 'http://x').searchParams;
    if (p.get('t') === 'tvsearch' && p.get('tmdbid')) seen.push(p.get('tmdbid')!);
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end(EMPTY);
  };
  const url = await listen(http.createServer(answer));
  const tvCaps = { version: CAPS_VERSION, movieSearchParams: ['q'], tvSearchParams: ['q', 'tmdbid', 'season', 'ep'] };
  const was = { ...configData };
  try {
    configData.indexers = [indexer('DrunkenSlug', url, tvCaps)];
    await quiet(() => indexerSearch(episode, listRuleOf(episode)));
  } finally {
    Object.assign(configData, was);
  }
  return seen;
}

test("an anime episode is asked by TMDB only with the show's TV TMDB id, never with a film's", async () => {
  const episode: SearchContext = { type: 'series', imdbId: 'tt0388629', title: 'One Piece', year: '1999', season: 1, episode: 6,
    isAnime: true };
  assert.deepEqual(await tmdbIdsAskedFor({ ...episode, animeResolvedIds: { tmdbId: '12345' } }), [], 'a film TMDB id alone: not asked by TMDB');
  assert.deepEqual(await tmdbIdsAskedFor({ ...episode, animeResolvedIds: { tmdbId: '12345', tmdbTvId: '37854' } }), ['37854'],
    'asked by the TV id');
});

/** The config file's saves, faked: what was written to config.json (parsed), with nothing written to the repo's file. */
function fakeConfigSaves(): { indexers: UsenetIndexer[] }[] {
  const saves: { indexers: UsenetIndexer[] }[] = [];
  const write = fs.writeFileSync, rename = fs.renameSync;
  mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, data: string, ...rest: unknown[]) => {
    if (String(p).startsWith(CONFIG_FILE)) { saves.push(JSON.parse(data)); return; }
    return (write as (...a: unknown[]) => void)(p, data, ...rest);
  });
  mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) !== CONFIG_FILE) rename(from, to);
  });
  return saves;
}

test("the default keep saves the fetched caps in the config file", async (t) => {
  t.after(() => mock.restoreAll());
  setCapsKeeper({ now: () => clock }); // the real keep: keepInConfig
  const saves = fakeConfigSaves();
  configData.indexers = [indexer('NinjaCentral', await listen(fakeIndexer(NINJA_CAPS, [])))];
  await fetched();
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].indexers.map(i => [i.name, i.caps]), [['NinjaCentral', { version: CAPS_VERSION,
    movieSearchParams: ['q', 'imdbid', 'genre'], tvSearchParams: ['q', 'rid', 'tvdbid', 'imdbid', 'tvmazeid', 'season', 'ep'] }]]);
  assert.deepEqual(configData.indexers[0].caps, saves[0].indexers[0].caps);
});

test("caps fetched for an address or key that changed while they were fetched are not kept", async (t) => {
  t.after(() => mock.restoreAll());
  setCapsKeeper({ now: () => clock });
  const saves = fakeConfigSaves();
  for (const change of [{ apiKey: 'a new key' }, { url: 'http://127.0.0.1:9/api' }]) {
    let answerCaps = () => {};
    const held = new Promise<void>(r => { answerCaps = r; });
    configData.indexers = [indexer('NinjaCentral', await listen(fakeIndexer(NINJA_CAPS, [], held)))];
    const fetching = captureLogs(() => prefetchIndexerCaps());
    configData.indexers = [{ ...configData.indexers[0], ...change }]; // the user edits the indexer meanwhile
    answerCaps();
    const log = await fetching;
    assert.equal(configData.indexers[0].caps, undefined, `not kept after ${Object.keys(change)[0]} changed`);
    assert.doesNotMatch(log, /fetched and kept/);
    assert.match(log, /Caps of NinjaCentral fetched but not kept: its address or key changed meanwhile/);
  }
  assert.deepEqual(saves, []);
});

test("caps saved as unknown (legacy empty lists, or lines that could not be read) are fetched; caps saved as read are not", async () => {
  const asked: Asked[] = [];
  const url = await listen(fakeIndexer(NINJA_CAPS, asked));
  configData.indexers = [
    indexer('Legacy', url, { movieSearchParams: [], tvSearchParams: [] }),
    indexer('Unread', url, { version: CAPS_VERSION }),
    indexer('NoIds', url, { version: CAPS_VERSION, movieSearchParams: [], tvSearchParams: [] }),
    indexer('Read', url, { version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] }),
  ];
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  await fetched();
  assert.deepEqual(kept.sort(), ['Legacy', 'Unread']);
  assert.equal(asked.filter(a => a.t === 'caps').length, 2);
});

/** A loopback address nothing listens on (the connection is refused), and a way to start the indexer there later. */
async function notYetUp(): Promise<{ url: string; comeUp: (server: http.Server) => Promise<void> }> {
  const probe = http.createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', () => r()));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(r => probe.close(() => r()));
  return {
    url: `http://127.0.0.1:${port}/api`,
    comeUp: async server => { servers.push(server); await new Promise<void>(r => server.listen(port, '127.0.0.1', () => r())); },
  };
}

test("a caps fetch that gets no answer (nothing listens yet) is tried again by the next search, which keeps the caps once the indexer is up", async () => {
  const asked: Asked[] = [];
  const later = await notYetUp();
  configData.indexers = [indexer('Later', later.url)];
  await quiet(() => prefetchIndexerCaps()); // Codename: Kaiju starts while nothing listens on the indexer's address
  assert.deepEqual(kept, []);

  await later.comeUp(fakeIndexer(NINJA_CAPS, asked));
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix))); // no time has passed: a refused connection starts no wait
  await fetched();
  assert.equal(asked.filter(a => a.t === 'caps').length, 1, 'the search fetched the caps');
  assert.deepEqual(kept, ['Later']);
});

test("a failed caps fetch keeps IMDb only and nothing is kept; one the indexer answered is tried again only after a while, one it never answered at once", async () => {
  const asked: Asked[] = [];
  const downAsked: Asked[] = [];
  configData.indexers = [
    indexer('WrongKey', await listen(fakeIndexer(WRONG_KEY, asked))),
    indexer('Down', await listen(fakeIndexer('down', downAsked))),
  ];
  await quiet(() => indexerSearch(...withListRule({ ...matrix, animeResolvedIds: { tmdbId: '603' } })));
  await fetched();

  for (const a of [asked, downAsked]) {
    assert.deepEqual(a.filter(x => x.t === 'movie').map(x => x.ids), [{ imdbid: '0133093' }], 'asked by IMDb only');
    assert.deepEqual(a.filter(x => x.t === 'search').map(x => x.cat), ['2000', '2000,5070'], 'and by name, then the last search, as the film was found nowhere');
  }
  assert.deepEqual(kept, []);
  assert.equal(configData.indexers[0].caps, undefined);

  const downCaps = () => downAsked.filter(a => a.t === 'caps').length;
  const downBefore = downCaps();
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  await fetched();
  assert.equal(asked.filter(a => a.t === 'caps').length, 1, 'not asked again at once');
  assert.ok(downCaps() > downBefore, 'a dropped connection is no answer: asked again at once');
  clock += CAPS_RETRY_MS;
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  await fetched();
  assert.equal(asked.filter(a => a.t === 'caps').length, 2, 'asked again once the while is over');
});

test("a caps fetch that got no turn in the indexer's line was never sent: the next search asks again", async (t) => {
  const asked: Asked[] = [];
  configData.indexers = [{ ...indexer('Busy', await listen(fakeIndexer(NINJA_CAPS, asked))), local: true, rateLimits: { maxConcurrent: 1 } }];
  const done = await line.waitForTurn({ indexer: 'Busy', kind: 'search', for: { what: 'page' }, timeoutMs: 60_000 });
  const logs = await captureLogs(async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fetching = prefetchIndexerCaps();
    for (let i = 0; i < 1000 && line.waitingFor('Busy') === 0; i++) await new Promise(r => setImmediate(r));
    assert.equal(line.waitingFor('Busy'), 1);
    t.mock.timers.tick(10_000);
    await fetching;
    t.mock.timers.reset();
  });
  assert.doesNotMatch(logs, /in an hour/);
  done();
  await fetched();
  assert.deepEqual([asked.map(a => a.t), kept], [['caps'], ['Busy']]);
});

test("a caps fetch that throws before it returns a promise does not stop that indexer's later fetches", async () => {
  let calls = 0;
  setCapsKeeper({ keep: keepInMemory, now: () => clock, fetchCaps: () => {
    calls++;
    if (calls === 1) throw new Error('thrown at once');
    return Promise.resolve({ version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] });
  } });
  configData.indexers = [indexer('Thrower', 'http://127.0.0.1:9/api')];
  await quiet(() => prefetchIndexerCaps());
  clock += CAPS_RETRY_MS;
  await quiet(() => prefetchIndexerCaps());
  assert.equal(calls, 2);
  assert.deepEqual(kept, ['Thrower']);
});

test("searches that start at once share one caps fetch; a switched-off indexer's caps are not fetched", async () => {
  const asked: Asked[] = [];
  const offAsked: Asked[] = [];
  configData.indexers = [
    indexer('DrunkenSlug', await listen(fakeIndexer(DS_CAPS, asked))),
    { ...indexer('Off', await listen(fakeIndexer(DS_CAPS, offAsked))), enabled: false },
  ];
  await quiet(() => Promise.all([indexerSearch(matrix, listRuleOf(matrix)), indexerSearch(matrix, listRuleOf(matrix))]));
  await fetched();
  assert.equal(asked.filter(a => a.t === 'caps').length, 1);
  assert.deepEqual(offAsked, []);
});

test("at startup the enabled indexers' caps are fetched, so the first search does not wait for them", async () => {
  const asked: Asked[] = [];
  configData.indexers = [indexer('NinjaCentral', await listen(fakeIndexer(NINJA_CAPS, asked)))];
  await quiet(() => prefetchIndexerCaps());
  assert.deepEqual(kept, ['NinjaCentral']);
  await quiet(() => indexerSearch(matrix, listRuleOf(matrix)));
  assert.equal(asked.filter(a => a.t === 'caps').length, 1);
});
