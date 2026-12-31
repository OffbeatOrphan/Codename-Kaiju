// The day's counts (src/indexers/dayCounts.ts): the user's own limits on searches and downloads in 24 hours, through the
// door, against an indexer that answers here; what a restart and a crash leave of them. On a clock the test moves.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/day-counts.test.ts
import './own-config.ts';
import { test, after, before, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { configData, updateIndexer } from '../../src/config/index.ts';
import { cooldown } from '../../src/indexers/cooldown.ts';
import { dayCounts } from '../../src/indexers/dayCounts.ts';
import { askThroughDoor, fetchThroughDoor, IndexerNotAskedError, type RequestKind } from '../../src/indexers/door.ts';
import type { RateLimits } from '../../src/indexers/rateLimits.ts';
import { flushIndexerState, indexerStateFile, rereadIndexerState } from '../../src/indexers/state.ts';
import { installShutdownHandlers } from '../../src/shutdown.ts';
import { captureLogs } from './capture-logs.ts';
import { ownStateFile } from './own-state-file.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const NOON = 1_800_000_000_000; // the start of a minute
let sent: string[] = [], hold: http.ServerResponse[] | undefined;
const server = http.createServer((req, res) => { sent.push(req.url!.slice(1)); if (hold) hold.push(res); else res.end('<caps/>'); });
let base = '';
before(async () => {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const saved = configData.indexers;
let name = '', n = 0;
const limit = (rateLimits: RateLimits | undefined, indexer = name) => {
  configData.indexers = [...configData.indexers.filter(i => i.name !== indexer), { name: indexer, url: base, apiKey: 'k', enabled: true, local: true, rateLimits }];
};
beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOON });
  ownStateFile();
  sent = []; hold = undefined;
  name = `Day ${++n}`; // each test its own line
});
afterEach(() => { rereadIndexerState(); mock.timers.reset(); configData.indexers = saved; });

/** Sends one, and says whether it went, or why not. */
async function ask(kind: RequestKind, indexer = name): Promise<string> {
  const asked = { indexer, kind, for: { what: 'page' as const }, timeoutMs: 15_000, local: true };
  try {
    if (kind === 'grab' || kind === 'test') await (await fetchThroughDoor(`${base}/${kind}`, { ...asked, firstHopLocal: true })).text();
    else await askThroughDoor(`${base}/${kind}`, { ...asked, params: {} });
    return 'sent';
  } catch (err) {
    assert.ok(err instanceof IndexerNotAskedError, String(err));
    return err.message;
  }
}
const askAll = async (kind: RequestKind, times: number) => { const all: string[] = []; for (let i = 0; i < times; i++) all.push(await ask(kind)); return all; };
const onDisk = () => JSON.parse(fs.readFileSync(indexerStateFile.path, 'utf8'));

test('at the limit that kind rests, the other goes on, and the page is told it is the user\'s own limit', async () => {
  limit({ grabsPerDay: 2 });
  assert.deepEqual(await askAll('grab', 2), ['sent', 'sent']);
  assert.match(await ask('grab'), /was not asked: your own limit of 2 downloads per day is reached/);
  assert.equal(await ask('search'), 'sent');
  assert.deepEqual(sent.map(s => s.split('?')[0]), ['grab', 'grab', 'search']);
  assert.deepEqual(cooldown.standing(name), { is: 'resting', only: 'grab', own: true, until: NOON + DAY + MINUTE, why: 'Your own limit of 2 downloads per day is reached' });
});

test('24 hours roll: each request leaves the day a day after it, never earlier', async () => {
  limit({ searchesPerDay: 2 });
  mock.timers.setTime(NOON + 59 * SECOND);
  assert.equal(await ask('search'), 'sent');
  mock.timers.setTime(NOON + 5 * HOUR);
  assert.equal(await ask('search'), 'sent');
  mock.timers.setTime(NOON + DAY + 59 * SECOND);
  assert.notEqual(await ask('search'), 'sent');
  mock.timers.setTime(NOON + DAY + MINUTE);
  assert.equal(await ask('search'), 'sent');
  assert.match(await ask('search'), /own limit of 2 searches/);
  mock.timers.setTime(NOON + DAY + 5 * HOUR + MINUTE);
  assert.equal(await ask('search'), 'sent');
});

test('a test search counts as a search and always goes, and the capabilities are not counted', async () => {
  limit({ searchesPerDay: 2 });
  assert.deepEqual([await ask('caps'), await ask('caps'), await ask('test'), await ask('search')], ['sent', 'sent', 'sent', 'sent']);
  assert.notEqual(await ask('search'), 'sent');
  mock.timers.setTime(NOON + HOUR);
  assert.equal(await ask('test'), 'sent');
  assert.equal(cooldown.standing(name).is, 'resting', 'its good answer does not end the user\'s own limit');
  mock.timers.setTime(NOON + DAY + MINUTE);
  assert.equal(await ask('search'), 'sent');
  assert.notEqual(await ask('search'), 'sent', 'the test search an hour later still counts');
});

test('many at once never pass the limit, and those that wait in line when it is reached leave it unsent', async () => {
  for (const more of [{}, { maxConcurrent: 1 }]) for (const kind of ['search', 'grab'] as const) {
    name = `Day ${++n}`; sent = [];
    limit({ searchesPerDay: 3, grabsPerDay: 3, ...more });
    const said = await Promise.all(Array.from({ length: 8 }, () => ask(kind)));
    assert.equal(sent.length, 3, JSON.stringify(more));
    assert.equal(said.filter(s => /your own limit of 3/.test(s)).length, 5);
  }
});

test('a raised or cleared number ends the rest at once, a lower one begins it', async () => {
  limit({ searchesPerDay: 2 });
  await askAll('search', 2);
  updateIndexer(name, { rateLimits: { searchesPerDay: 3 } });
  assert.equal(cooldown.standing(name).is, 'open');
  assert.equal(await ask('search'), 'sent');
  assert.notEqual(await ask('search'), 'sent');
  updateIndexer(name, { rateLimits: undefined });
  assert.equal(cooldown.standing(name).is, 'open');
  mock.timers.setTime(NOON + HOUR);
  assert.equal(await ask('search'), 'sent');
  updateIndexer(name, { rateLimits: { searchesPerDay: 1 } });
  const now = cooldown.standing(name);
  assert.ok(now.is === 'resting' && now.own && now.until === NOON + HOUR + DAY + MINUTE, 'until fewer than the new number are left');
});

test('a lower number holds for those that wait already', async () => {
  limit({ searchesPerDay: 9, maxConcurrent: 1 });
  hold = [];
  const first = ask('search'), waits = ask('search');
  while (hold.length === 0) await new Promise(r => setImmediate(r));
  updateIndexer(name, { rateLimits: { searchesPerDay: 1, maxConcurrent: 1 } });
  mock.timers.tick(1_000);
  assert.match(await waits, /your own limit of 1 search per day/);
  hold[0].end('<caps/>');
  assert.equal(await first, 'sent');
  assert.equal(sent.length, 1);
});

test('those that wait and may all go at once still keep to the day: the rest leave unsent and are not counted', async () => {
  limit({ searchesPerDay: 3, maxConcurrent: 1 });
  hold = [];
  const all = Array.from({ length: 6 }, () => ask('search'));
  while (hold.length === 0) await new Promise(r => setImmediate(r));
  updateIndexer(name, { rateLimits: { searchesPerDay: 3 } });
  mock.timers.tick(1_000);
  while (hold.length < 3) await new Promise(r => setImmediate(r));
  for (const res of hold) res.end('<caps/>');
  assert.equal((await Promise.all(all)).filter(s => s === 'sent').length, 3);
  assert.equal(sent.length, 3);
  flushIndexerState();
  assert.deepEqual(onDisk().days[name].search, [[NOON / MINUTE, 3]]);
});

test('a stop saves the counts, and a restart goes on with them', async () => {
  limit({ grabsPerDay: 3 });
  await askAll('grab', 2);
  assert.ok(!fs.existsSync(indexerStateFile.path), 'not written at each request');
  const before = process.listeners('SIGTERM');
  const exit = mock.method(process, 'exit', () => undefined as never);
  try {
    installShutdownHandlers(async () => {});
    await captureLogs(async () => { process.emit('SIGTERM'); await new Promise(r => setImmediate(r)); });
  } finally {
    for (const l of process.listeners('SIGTERM')) if (!before.includes(l)) process.removeListener('SIGTERM', l);
    exit.mock.restore();
  }
  rereadIndexerState();
  assert.equal(await ask('grab'), 'sent');
  assert.notEqual(await ask('grab'), 'sent');
});

test('a crash loses a second at most, and nothing once the limit was reached', async () => {
  limit({ grabsPerDay: 4 });
  await ask('grab');
  mock.timers.tick(1_000);
  await ask('grab');
  rereadIndexerState();
  assert.deepEqual(onDisk().days[name].grab, [[NOON / MINUTE, 1]]);
  await askAll('grab', 3);
  rereadIndexerState();
  assert.equal(cooldown.standing(name).is, 'resting');
  assert.notEqual(await ask('grab'), 'sent');
});

test('the file stays small: one number a minute, and none older than a day', () => {
  limit(undefined);
  for (let i = 0; i < 2 * 1440; i++) {
    mock.timers.setTime(NOON + i * MINUTE);
    for (let k = 0; k < 3; k++) dayCounts.count(name, 'search');
  }
  flushIndexerState();
  assert.equal(onDisk().days[name].search.length, 1441);
  assert.ok(onDisk().days[name].search.every((m: number[]) => m[1] === 3));
});

test('a clock set back, a damaged entry: never a rest longer than a day', async () => {
  limit({ grabsPerDay: 1 });
  mock.timers.setTime(NOON + 400 * DAY);
  await ask('grab');
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOON });
  dayCounts.followLimits(name); // as at the start
  assert.deepEqual((cooldown.standing(name) as { until?: number }).until, NOON + DAY + MINUTE);
  for (const bad of [[[1]], 'x', [[NOON / MINUTE, -5]], [['a', 'b']], { a: 1 }]) {
    fs.writeFileSync(indexerStateFile.path, JSON.stringify({ days: { [name]: { grab: bad } } }));
    rereadIndexerState();
    assert.equal(dayCounts.full(name, 'grab'), undefined, JSON.stringify(bad));
  }
});

// Last in this file: the module that starts again here takes the counts over from the one the other tests use.
test('a number changed in the settings file while the app was stopped holds from the start', async () => {
  limit({ grabsPerDay: 1 });
  await ask('grab');
  assert.equal(cooldown.standing(name).is, 'resting');
  limit({ grabsPerDay: 5 });
  rereadIndexerState();
  const again = '../../src/indexers/dayCounts.ts?again';
  await import(again);
  assert.equal(cooldown.standing(name).is, 'open');
});
