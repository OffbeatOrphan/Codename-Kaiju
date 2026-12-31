// A title's list whose searches wait in an indexer's line (Rate limits), asked as a player asks for it: the Backup
// indexers don't wait for the line, a list that lacks a search is shown and not kept, and an older list's searches leave
// the line once nobody waits for them.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/list-line.test.ts
import { test, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import { captureLogs } from './capture-logs.ts';
import { redirectConfigDir } from './redirect-config.ts';
import { until } from './stand-in-reactor.ts';
import type { BiomePicks } from '../../src/biome/picks.ts';

const redirected = redirectConfigDir('ck-list-line-');
const LAPTOP = 'laptop-key', TV = 'tv-key', PHONE = 'phone-key';
/** The phone's Biome plays nothing sharper than 720p, so it keeps none of the 1080p Sources. */
const PHONE_PICKS: BiomePicks = {
  screenSharpness: '720p', screenColor: 'sdr',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['720p']], source: [], service: [],
  color: [['sdr']], extras: [], maxGbPerHour: null, holdOn: 'sharpness',
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
};
fs.writeFileSync(path.join(redirected.tmpDir, 'users.json'), JSON.stringify({
  version: 1,
  users: [{
    id: 'one', name: 'One', createdAt: '2026-11-01T00:00:00.000Z',
    manifests: [{ id: LAPTOP, name: 'Laptop', createdAt: '2026-11-01T00:00:00.000Z' }, { id: TV, name: 'TV', createdAt: '2026-11-02T00:00:00.000Z' },
      { id: PHONE, name: 'Phone', createdAt: '2026-11-03T00:00:00.000Z', filters: { picks: PHONE_PICKS } }],
  }],
}));
const { configData } = await import('../../src/config/index.ts');
const { clearSearchCache, streamsFor } = await import('../../src/addon/index.ts');
const { updateIndexer } = await import('../../src/config/index.ts');
const { getIndexerTable } = await import('../../src/indexers/indexerTable.ts');
const { clearKeptSearches } = await import('../../src/indexers/searchCache.ts');
const { forgetIndexerState } = await import('../../src/indexers/state.ts');
const { line } = await import('../../src/indexers/line.ts');
const { getIndexerStats, resetAllStats } = await import('../../src/statsTracker.ts');
const { showingOf } = await import('../../src/play/showing.ts');
const { sessionKeyOf } = await import('../../src/play/playContext.ts');
const { searchScopeOf } = await import('../../src/config/deviceProfiles.ts');
const { requestContext } = await import('../../src/requestContext.ts');

const servers: http.Server[] = [];
/** An indexer that has every film by its name, in `sharpness`, unless it has `nothing`, is `broken` or `refuses` (429); `asked` holds each search's film. */
async function indexer(name: string, { sharpness = '1080p', ...more }: { backup?: boolean; backupLevel?: number; rateLimits?: object; sharpness?: string } = {}) {
  const size = 8e9 + servers.length * 3e8;
  const asked: string[] = [], waiting: (() => void)[] = [];
  const its = { name, asked, nothing: false, held: false, broken: false, refuses: false, release() { its.held = false; waiting.splice(0).forEach(go => go()); }, entry: {} as object };
  const server = http.createServer((req, res) => {
    const q = new URL(req.url ?? '', 'http://x').searchParams;
    const film = /Film (\d+)/.exec(q.get('q') ?? '')?.[1] ?? '?';
    asked.push(film);
    const item = its.nothing || film === '?' ? '' : `<item><title>Synthetic.Film.${film}.2020.${sharpness}.WEB.H264-${name.toUpperCase()}</title><guid>${name}${film}</guid><link>http://127.0.0.1/${name}/${film}.nzb</link>`
      + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="${size}"/></item>`;
    const send = () => res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="${item ? 1 : 0}"/>${item}</channel></rss>`);
    if (its.refuses) res.writeHead(429, { 'Retry-After': '60' }).end();
    else if (its.broken) res.writeHead(500).end();
    else if (its.held) waiting.push(send); else send();
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  its.entry = { name, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/api`, apiKey: 'k', enabled: true, local: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] }, ...more };
  return its;
}
const limited = { rateLimits: { maxConcurrent: 1 } };

const cinemeta = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1') return cfg;
  const id = /tt\d+/.exec(url.pathname)?.[0];
  cfg.adapter = async () => (id && url.host === 'v3-cinemeta.strem.io'
    ? { data: { meta: { id, imdb_id: id, type: 'movie', name: `Synthetic Film ${id.slice(-4)}`, year: '2020', releaseInfo: '2020' } }, status: 200, statusText: 'OK', headers: {}, config: cfg }
    : { data: {}, status: 404, statusText: 'Not Found', headers: {}, config: cfg });
  return cfg;
});
const saved = { ...configData }, savedTimeout = process.env.SEARCH_TIMEOUT;
beforeEach(() => {
  delete process.env.SEARCH_TIMEOUT;
  clearSearchCache();
  resetAllStats();
  Object.assign(configData, { searchConfig: {}, devDiagnostics: false, play: { ...saved.play, whenToResolve: 'on-tile-selection' } });
});
after(() => {
  if (savedTimeout === undefined) delete process.env.SEARCH_TIMEOUT; else process.env.SEARCH_TIMEOUT = savedTimeout;
  axios.interceptors.request.eject(cinemeta);
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  Object.assign(configData, saved);
  redirected.restore();
});
const use = (...its: { entry: object }[]) => { configData.indexers = its.map(i => i.entry) as never; };

let films = 1000;
const newFilm = () => { const n = String(++films); return { n, id: `tt770${n}` }; };
const list = async (id: string, manifestKey = LAPTOP): Promise<string> =>
  JSON.stringify((await requestContext.run({ baseUrl: 'http://127.0.0.1:7000', pathPrefix: '', manifestKey }, () => streamsFor('movie', id))).streams);
/** Takes the only turn in the indexer's line; the function gives it back. */
const fill = (its: { name: string }) => line.waitForTurn({ indexer: its.name, kind: 'search', for: { what: 'page' }, timeoutMs: 60_000 });
const from = (streams: string, its: { name: string }) => streams.includes(`🗂️ ${its.name}`);
/** Lets everything that is ready run, the network too, so many times over. */
const turns = async (n: number) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
/** The list, opened again and again, holds the indexer's Source. */
const untilListed = async (id: string, its: { name: string }, manifestKey = LAPTOP) => {
  let streams = '';
  for (const end = Date.now() + 5_000; !from(streams, its); streams = await list(id, manifestKey)) {
    assert.ok(Date.now() < end, `${its.name}'s Source joins the list: ${streams}`);
    await turns(1); // a kept list answers before the network gets its turn
  }
};
/** Runs `fn` with a list's step lines and console lines at hand. */
const logged = async (fn: (lines: () => string[]) => Promise<void>) => {
  const lines: string[] = [], log = console.log;
  await captureLogs(async () => {
    const inner = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); inner(...args); };
    try { await fn(() => lines); } finally { console.log = inner; }
  });
  assert.equal(console.log, log);
};
const waits = (its: { name: string }) => line.waitingFor(its.name);

test('the others only wait for their turn: the Backup is asked at once, and the waiting searches keep their place', async () => {
  const main = await indexer('Main1', limited), spare = await indexer('Spare1', { backup: true });
  use(main, spare);
  const film = newFilm(), done = await fill(main);
  const streams = await list(film.id);
  assert.ok(from(streams, spare));
  assert.deepEqual(main.asked, [], 'the list did not wait for the line');
  assert.ok(waits(main) > 0);
  done();
  await until(() => main.asked.length > 0, 'the waiting search is sent');
  await untilListed(film.id, main);
});

test('a sure Source from another indexer: the list goes out, and no Backup is asked', async () => {
  const fast = await indexer('Fast2'), slow = await indexer('Slow2', limited), spare = await indexer('Spare2', { backup: true });
  use(fast, slow, spare);
  const done = await fill(slow);
  const streams = await list(newFilm().id);
  assert.ok(from(streams, fast));
  await new Promise(r => setImmediate(r));
  assert.deepEqual([slow.asked, spare.asked], [[], []]);
  done();
});

test('a search that was sent is waited for before the Backup is asked', async () => {
  const sent = await indexer('Sent3'), slow = await indexer('Slow3', limited), spare = await indexer('Spare3', { backup: true });
  sent.nothing = sent.held = true;
  use(sent, slow, spare);
  const done = await fill(slow);
  const asking = list(newFilm().id);
  await until(() => sent.asked.length > 0 && waits(slow) > 0, 'one is sent, one waits');
  await turns(50);
  assert.deepEqual(spare.asked, []);
  sent.release();
  assert.ok(from(await asking, spare));
  done();
});

test('a search that gets no turn in time: the list is shown without it and not kept, and the indexer has not failed', async () => {
  process.env.SEARCH_TIMEOUT = '1';
  const fast = await indexer('Fast4'), slow = await indexer('Slow4', limited);
  use(fast, slow);
  const film = newFilm(), done = await fill(slow);
  await logged(async lines => {
    assert.ok(from(await list(film.id), fast));
    await until(() => lines().some(l => l.includes('Late answer for')), 'the wait runs out');
  });
  assert.deepEqual(slow.asked, []);
  assert.equal(getIndexerStats('Slow4'), null, 'no search of it in the statistics');
  done();
  await list(film.id);
  await until(() => slow.asked.length > 0, 'the next opening asks again');
  await untilListed(film.id, slow);
});

test('the user\'s own limit for the day: a list without that indexer is not kept, it has not failed, and a raised number brings it back', async () => {
  const fast = await indexer('Fast11'), full = await indexer('Full11', { rateLimits: { searchesPerDay: 1 } });
  use(fast, full);
  (await fill(full))();
  const film = newFilm();
  await logged(async lines => {
    const streams = await list(film.id);
    assert.deepEqual([from(streams, fast), from(streams, full)], [true, false]);
    await until(() => lines().some(l => /The list for .* is not saved/.test(l)), 'the list is not kept');
  });
  assert.deepEqual(full.asked, []);
  assert.equal(getIndexerStats('Full11'), null, 'no search of it in the statistics');
  const table = await getIndexerTable({ withLookups: false }), { state } = table.indexers.find(i => i.name === 'Full11')!;
  assert.equal(state.tone, 'warn');
  assert.equal(state.message, 'Your own limit of 1 search per day is reached');
  assert.deepEqual([state.resting?.only, state.resting?.own], ['search', true]);
  assert.deepEqual(full.asked, [], 'the page does not ask it either');
  updateIndexer('Full11', { rateLimits: { searchesPerDay: 50 } });
  await list(film.id);
  await untilListed(film.id, full);
});

test('one search times out and the next is held back by the user\'s own limit: the indexer has not failed', async () => {
  process.env.SEARCH_TIMEOUT = '1';
  const slow = await indexer('Slow13', { rateLimits: { searchesPerDay: 1 } });
  (slow.entry as { caps: object }).caps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] };
  slow.held = true;
  use(slow);
  await list(newFilm().id);
  assert.equal(slow.asked.length, 1, 'the other search was held back');
  const { failedQueries, queryHistory } = getIndexerStats('Slow13')!;
  assert.deepEqual([failedQueries, queryHistory.map(q => q.errorMessage)], [0, [undefined]]);
});

test('a Backup asked early that fails: the list is not kept, though the others answered in the end', async () => {
  const main = await indexer('Main12', limited), spare = await indexer('Spare12', { backup: true });
  spare.broken = true;
  use(main, spare);
  const film = newFilm(), done = await fill(main);
  await logged(async lines => {
    const asking = list(film.id);
    await until(() => spare.asked.length > 0, 'the Backup is asked');
    done();
    await asking;
    await untilListed(film.id, main);
    await until(() => lines().some(l => /The list for .* is not saved/.test(l)), 'the list is not kept');
  });
});

test('what a search waited in line is not taken for the indexer\'s own time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const slow = await indexer('Slow5', limited);
  use(slow);
  const done = await fill(slow);
  const asking = list(newFilm().id);
  await until(() => waits(slow) > 0, 'it waits');
  t.mock.timers.tick(10_000);
  done();
  await asking;
  assert.ok(getIndexerStats('Slow5')!.queryHistory[0].responseTime < 5_000);
});

test('a newer list on the same Biome: the older one\'s waiting searches are dropped unsent', async () => {
  const slow = await indexer('Slow6', limited);
  use(slow);
  const old = newFilm(), next = newFilm(), done = await fill(slow);
  const older = list(old.id);
  await until(() => waits(slow) > 0, 'the older list waits');
  const newer = list(next.id);
  assert.ok(!from(await older, slow));
  done();
  assert.ok(from(await newer, slow));
  assert.deepEqual([...new Set(slow.asked)], [next.n]);
  assert.equal(getIndexerStats('Slow6')!.failedQueries, 0);
  assert.ok(from(await list(old.id), slow), 'opened again, it is asked for');
});

for (const [who, wait] of [
  ['another Biome opened the same list', async (id: string) => { await list(id, TV); }],
  ['a press waits on it', async (id: string) => { showingOf(sessionKeyOf(LAPTOP, 'movie', id)).opened({}, { fresh: true, ci: 0 }); }],
] as const) {
  test(`a newer list, while ${who}: the older one's waiting searches stay`, async () => {
    assert.equal(searchScopeOf(LAPTOP), searchScopeOf(TV), 'one user\'s Biomes share a search');
    const n = ++films;
    const fast = await indexer(`Fast${n}`), slow = await indexer(`Slow${n}`, limited);
    use(fast, slow);
    const old = newFilm(), done = await fill(slow);
    await list(old.id);
    await wait(old.id);
    await list(newFilm().id);
    done();
    await until(() => slow.asked.includes(old.n), 'the older list\'s search is sent');
  });
}

test('two Biomes share a search that waits: one opens another list, and the other still gets its answer', async () => {
  const slow = await indexer('Slow7', limited);
  use(slow);
  const film = newFilm(), done = await fill(slow);
  const laptop = list(film.id);
  await until(() => waits(slow) > 0, 'it waits');
  const before = waits(slow), tv = list(film.id, TV);
  await turns(50);
  assert.equal(waits(slow), before, 'shared');
  const other = list(newFilm().id);
  await laptop;
  done();
  assert.ok(from(await tv, slow));
  assert.equal(slow.asked.filter(n => n === film.n).length, 1, 'asked once for both');
  await other;
});

test('an indexer\'s kept answer is a sure Source: the list does not wait for its other searches in line, nor ask the Backup', async () => {
  const slow = await indexer('Slow9', limited), spare = await indexer('Spare9', { backup: true });
  use(slow, spare);
  const film = newFilm();
  await list(film.id);
  (slow.entry as { caps: object }).caps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] }; // a search not asked before, so another list too
  const done = await fill(slow);
  assert.ok(from(await list(film.id), slow));
  assert.deepEqual(spare.asked, []);
  done();
});

test('titles opened at once on several Biomes: together they keep to the burst and to the most at once', async () => {
  process.env.SEARCH_TIMEOUT = '1';
  const burst = await indexer('Burst10', { rateLimits: { burst: 6, perMinute: 1 } }), few = await indexer('Few10', { rateLimits: { maxConcurrent: 2 } });
  few.held = true;
  use(burst, few);
  const open = Array.from({ length: 9 }, (_, i) => list(newFilm().id, `biome-${i}`));
  await until(() => burst.asked.length === 6 && few.asked.length === 2 && waits(burst) > 0 && waits(few) > 0, 'both lines are full');
  await Promise.all(open);
  await until(() => waits(burst) + waits(few) === 0, 'the rest gives up');
  assert.deepEqual([burst.asked.length, few.asked.length], [6, 2]);
});

test('without Rate limits a newer list stops nothing: the older one is finished and kept', async () => {
  const plain = await indexer('Plain8');
  plain.held = true;
  use(plain);
  const old = newFilm();
  const older = list(old.id);
  await until(() => plain.asked.length > 0, 'the older list is searched');
  const newer = list(newFilm().id);
  await until(() => new Set(plain.asked).size > 1, 'the newer one too');
  plain.release();
  assert.ok(from(await older, plain));
  await newer;
  const before = plain.asked.length;
  assert.ok(from(await list(old.id), plain));
  assert.equal(plain.asked.length, before, 'kept');
});

/** A main indexer whose Source the phone's Biome does not keep, and a Backup that has one for it. */
const forThePhone = async (n: number) => {
  const main = await indexer(`Main${n}`), spare = await indexer(`Spare${n}`, { backup: true, sharpness: '720p' });
  use(main, spare);
  const back = () => { spare.refuses = spare.broken = false; forgetIndexerState(spare.name); };
  return { main, spare, back, film: newFilm() };
};

for (const how of ['refuses', 'broken'] as const) {
  test(`no sure Source, and the Backup ${how === 'refuses' ? 'refuses, then rests' : 'fails'}: the list is not kept, and the Backup's Sources are there once it is back`, async () => {
    const { spare, back, film } = await forThePhone(how === 'refuses' ? 14 : 15);
    spare[how] = true;
    for (let i = 0; i < 2; i++) assert.ok(!from(await list(film.id, PHONE), spare));
    back();
    assert.ok(from(await list(film.id, PHONE), spare));
    clearKeptSearches();
    const asked = spare.asked.length;
    assert.ok(from(await list(film.id, PHONE), spare));
    assert.equal(spare.asked.length, asked, 'the list with every answer is kept');
  });

  test(`a Biome that needs the Backup of a kept list, while it ${how === 'refuses' ? 'refuses' : 'fails'}: the kept list stays, and the Backup is asked again at the next opening`, async () => {
    const { main, spare, back, film } = await forThePhone(how === 'refuses' ? 16 : 17);
    assert.ok(from(await list(film.id), main));
    assert.deepEqual(spare.asked, [], 'not needed');
    spare[how] = true;
    assert.ok(!from(await list(film.id, PHONE), spare));
    assert.ok(spare.asked.length > 0);
    clearKeptSearches();
    const asked = main.asked.length;
    assert.ok(from(await list(film.id), main));
    back();
    assert.ok(from(await list(film.id, PHONE), spare));
    assert.equal(main.asked.length, asked, 'only the Backup is asked');
    clearKeptSearches();
    const later = spare.asked.length;
    assert.ok(from(await list(film.id, PHONE), spare));
    assert.equal(spare.asked.length, later, 'its answer is kept');
  });
}

test('a Backup that rests and was not needed changes nothing: the list is kept', async () => {
  const { main, spare, film } = await forThePhone(18);
  spare.refuses = true;
  await list(newFilm().id, PHONE);
  const asked = spare.asked.length;
  assert.ok(asked > 0, 'it refused, and rests');
  assert.ok(from(await list(film.id), main));
  clearKeptSearches();
  const before = main.asked.length;
  assert.ok(from(await list(film.id), main));
  assert.deepEqual([main.asked.length, spare.asked.length], [before, asked]);
});

/** A main indexer and one on each of Backup 1, 2 and 5 (nobody is on 3 or 4), that have every film in these sharpnesses. */
const inSteps = async (n: number, [main, one, two, three]: string[], mainLimits = {}) => [
  await indexer(`Main${n}`, { sharpness: main, ...mainLimits }), await indexer(`First${n}`, { sharpness: one, backup: true }),
  await indexer(`Second${n}`, { sharpness: two, backup: true, backupLevel: 2 }), await indexer(`Third${n}`, { sharpness: three, backup: true, backupLevel: 5 }),
];
const askedOf = (its: { asked: string[] }[]) => its.map(i => i.asked.length > 0);

test('the Backups are asked in their order: the first step with a sure Source leaves the ones after it unasked', async () => {
  const its = await inSteps(20, ['1080p', '1080p', '720p', '720p']);
  use(...its);
  const film = newFilm();
  assert.ok(from(await list(film.id, PHONE), its[2]));
  assert.deepEqual(askedOf(its), [true, true, true, false]);
});

test('a gap in the numbers is no fault: the next Backup in use is asked', async () => {
  const its = await inSteps(28, ['1080p', '1080p', '1080p', '720p']);
  use(...its);
  assert.ok(from(await list(newFilm().id, PHONE), its[3]));
  assert.deepEqual(askedOf(its), [true, true, true, true]);
});

test('two indexers on the same Backup are asked together, and Backup 2 waits for both', async () => {
  const main = await indexer('Main21'), one = await indexer('One21', { backup: true }), other = await indexer('Other21', { backup: true });
  const second = await indexer('Second21', { backup: true, backupLevel: 2, sharpness: '720p' });
  use(main, second, one, other);
  one.held = other.held = true;
  const film = newFilm(), streams = list(film.id, PHONE);
  await until(() => one.asked.length > 0 && other.asked.length > 0, 'both are asked');
  one.release();
  await turns(20);
  assert.deepEqual(second.asked, []);
  other.release();
  assert.ok(from(await streams, second));
});

test('with every indexer a Backup, the lowest one in use is asked first', async () => {
  const [, , two, three] = await inSteps(22, ['1080p', '1080p', '1080p', '1080p']);
  use(three, two);
  assert.ok(from(await list(newFilm().id), two));
  assert.deepEqual(askedOf([two, three]), [true, false]);
});

for (const how of ['refuses', 'broken'] as const) {
  test(`Backup 1 ${how === 'refuses' ? 'refuses, then rests' : 'fails'}: Backup 2 is asked, and the list is not kept`, async () => {
    const its = await inSteps(how === 'refuses' ? 23 : 24, ['1080p', '720p', '720p', '720p']);
    use(...its);
    its[1][how] = true;
    const film = newFilm();
    for (let i = 0; i < 2; i++) assert.ok(from(await list(film.id, PHONE), its[2]));
    its[1].refuses = its[1].broken = false;
    forgetIndexerState(its[1].name);
    await untilListed(film.id, its[1], PHONE); // searched again, and Backup 1 is back
    assert.deepEqual(its[3].asked, []);
  });
}

test('Backup 1 only waits for its turn: Backup 2 is asked at once; one that was sent is waited for', async () => {
  const main = await indexer('Main25', { sharpness: '1080p' }), one = await indexer('One25', { backup: true, sharpness: '720p', ...limited });
  const two = await indexer('Two25', { backup: true, backupLevel: 2, sharpness: '720p' });
  use(main, one, two);
  const done = await fill(one), film = newFilm();
  assert.ok(from(await list(film.id, PHONE), two));
  assert.deepEqual(one.asked, []);
  done();
  await untilListed(film.id, one);
  const asked = two.asked.length;
  one.held = true;
  const next = newFilm(), streams = list(next.id, PHONE);
  await until(() => one.asked.includes(next.n), 'Backup 1 is asked');
  await turns(20);
  assert.equal(two.asked.length, asked);
  one.release();
  assert.ok(from(await streams, one));
  assert.equal(two.asked.length, asked);
});

test('a Biome with no sure Source in a kept list asks the next Backups only as far as it needs, once for every Biome', async () => {
  const its = await inSteps(26, ['1080p', '1080p', '720p', '720p']);
  use(...its);
  const film = newFilm();
  await list(film.id);
  assert.deepEqual(askedOf(its), [true, false, false, false], 'the laptop needs none');
  const [phone, again] = await Promise.all([list(film.id, PHONE), list(film.id, PHONE)]);
  assert.ok(from(phone, its[2]) && from(again, its[2]));
  clearKeptSearches();
  const asked = its.map(i => i.asked.length);
  assert.ok(from(await list(film.id, PHONE), its[2]));
  assert.ok(from(await list(film.id), its[1]), 'its answer is in the laptop\'s list too');
  assert.deepEqual(its.map(i => i.asked.length), asked);
  assert.deepEqual(asked.map((n, i) => n === (i === 3 ? 0 : asked[0])), [true, true, true, true], 'each one once');
});

test('a Biome that needs the Backups of a kept list, while Backup 1 only waits for its turn: Backup 2\'s Source is listed', async () => {
  const main = await indexer('Main27'), one = await indexer('One27', { backup: true, sharpness: '720p', ...limited });
  const two = await indexer('Two27', { backup: true, backupLevel: 2, sharpness: '720p' });
  use(main, one, two);
  const film = newFilm();
  await list(film.id);
  const done = await fill(one);
  assert.ok(from(await list(film.id, PHONE), two));
  assert.deepEqual(one.asked, []);
  done();
  await untilListed(film.id, one, PHONE);
});

test('a list that fails before its search was sent is no search under way: the next list stops nothing', async () => {
  const plain = await indexer('Plain19');
  use(plain);
  configData.devDiagnostics = true;
  const { log, error } = console;
  let failed = '';
  console.log = (...args: unknown[]) => { if (/"step":"title_lookup"(?!.*"place")/.test(String(args[0]))) throw new Error('the log is gone'); };
  console.error = (...args: unknown[]) => { failed += args.join(' '); };
  try { await list(newFilm().id); } finally { Object.assign(console, { log, error }); }
  assert.match(failed, /the log is gone/);
  assert.deepEqual(plain.asked, []);
  const stop = mock.method(AbortController.prototype, 'abort');
  await list(newFilm().id);
  const stopped = stop.mock.calls.filter(c => /nobody waits for this list/.test(String(c.arguments[0])));
  stop.mock.restore();
  assert.equal(stopped.length, 0);
});
