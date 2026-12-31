// The line (src/indexers/line.ts): burst, requests per minute and "most at once" of one indexer, who goes first, and
// what becomes of a request that is stopped or waits too long. On a clock the test moves.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-line.test.ts
import './own-config.ts';
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { addIndexer, configData, deleteIndexer, updateIndexer } from '../../src/config/index.ts';
import type { RequestFor, RequestKind } from '../../src/indexers/door.ts';
import { removeIndexer, restoreIndexer } from '../../src/indexers/indexerTable.ts';
import { line, NoTurnError } from '../../src/indexers/line.ts';
import type { RateLimits } from '../../src/indexers/rateLimits.ts';
import { captureLogs } from './capture-logs.ts';

const saved = configData.indexers;
let name = '', n = 0;
beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  name = `Line ${++n}`; // each test its own line
});
afterEach(() => { mock.timers.reset(); configData.indexers = saved; });

const limit = (rateLimits: RateLimits | undefined, indexer = name) => {
  configData.indexers = [...configData.indexers.filter(i => i.name !== indexer), { name: indexer, url: 'http://i/api', apiKey: 'k', enabled: true, rateLimits }];
};
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
/** Moves the clock second by second, as a timer set meanwhile must run too. */
const pass = async (ms: number) => { for (let left = ms; left > 0; left -= 100) { mock.timers.tick(Math.min(100, left)); await settle(); } };

const PRESS: RequestFor = { what: 'press' }, AMBUSH: RequestFor = { what: 'ambush' };
let lists = 1000;
const listNo = (): RequestFor => ({ what: 'list', list: ++lists });

/** What was sent, in order, with when; `done` gives its turn back. */
interface Sent { what: string; at: number; done: () => void }
const queue = () => {
  const sent: Sent[] = [], failed: { what: string; at: number; err: any }[] = [];
  const start = Date.now();
  const ask = (what: string, kind: RequestKind = 'search', forWhat: RequestFor = { what: 'page' }, more: { stop?: AbortSignal; timeoutMs?: number; indexer?: string } = {}) => {
    line.waitForTurn({ indexer: name, kind, for: forWhat, timeoutMs: 15_000, ...more }).then(
      done => sent.push({ what, at: Date.now() - start, done }), err => failed.push({ what, at: Date.now() - start, err }));
  };
  return { sent, failed, ask, names: () => sent.map(s => s.what) };
};

test('without limits every request goes out at once', async () => {
  limit(undefined);
  const q = queue();
  for (let i = 0; i < 40; i++) q.ask(`${i}`);
  await settle();
  assert.equal(q.sent.length, 40);
});

test('burst 6 and 20 a minute: never more than 26 in any 60 s, and the full rate is used', async () => {
  limit({ burst: 6, perMinute: 20 });
  const q = queue();
  for (let i = 0; i < 100; i++) q.ask(`${i}`, 'search', { what: 'page' }, { timeoutMs: 600_000 });
  await settle();
  assert.equal(q.sent.length, 6, 'the burst at once');
  await pass(90_000);
  for (const s of q.sent) s.done();
  await pass(90_000);
  const at = q.sent.map(s => s.at);
  for (const from of at) assert.ok(at.filter(t => t >= from && t <= from + 60_000).length <= 26, `more than 26 from ${from} on`);
  assert.ok(q.sent.length >= 65 && q.sent.length <= 66, `${q.sent.length} in 180 s`);
});

test('requests per minute alone: the burst counts as 1', async () => {
  limit({ perMinute: 60 });
  const q = queue();
  for (let i = 0; i < 4; i++) q.ask(`${i}`);
  await settle();
  assert.equal(q.sent.length, 1);
  await pass(2_000);
  assert.equal(q.sent.length, 3);
});

test('never more at once than "most at once": a turn is free again only once the answer was read', async () => {
  limit({ maxConcurrent: 2 });
  const q = queue();
  for (let i = 0; i < 5; i++) q.ask(`${i}`);
  await pass(5_000);
  assert.deepEqual(q.names(), ['0', '1']);
  q.sent[0].done();
  await settle();
  assert.deepEqual(q.names(), ['0', '1', '2']);
});

test('the order: a press, other downloads, the newest list, older lists; first come first served within each', async () => {
  limit({ maxConcurrent: 1 });
  const q = queue();
  const older = listNo(), old = listNo(), newest = listNo();
  q.ask('first', 'search', newest);
  q.ask('older 1', 'search', older); q.ask('old 1', 'search', old); q.ask('older 2', 'search', older);
  q.ask('newest 1', 'search', newest); q.ask('caps', 'caps'); q.ask('newest 2', 'search', newest);
  q.ask('ambush', 'grab', AMBUSH); q.ask('press', 'grab', PRESS); q.ask('ambush 2', 'grab', AMBUSH);
  for (let i = 0; i < 10; i++) { await settle(); q.sent[i]?.done(); }
  assert.deepEqual(q.names(), ['first', 'press', 'ambush', 'ambush 2', 'newest 1', 'caps', 'newest 2', 'old 1', 'older 1', 'older 2']);
});

test('newest list is per waiting line: a newer list on another indexer does not demote this line\'s newest list below caps or older lists', async () => {
  const other = `${name} Other`;
  limit({ maxConcurrent: 1 });
  limit({ maxConcurrent: 1 }, other);
  const q = queue();
  const list1 = listNo(), list2 = listNo(), list3 = listNo();
  q.ask('other-block', 'search', list3, { indexer: other });
  q.ask('other-list3', 'search', list3, { indexer: other });
  q.ask('block', 'search', list1);
  q.ask('list1', 'search', list1);
  q.ask('list2a', 'search', list2);
  q.ask('caps', 'caps');
  q.ask('list2b', 'search', list2);
  for (let i = 0; i < 6; i++) { await settle(); for (const s of q.sent) s.done(); }
  const onThis = q.names().filter(w => !w.startsWith('other-'));
  assert.deepEqual(onThis, ['block', 'list2a', 'caps', 'list2b', 'list1']);
});

test('clearing limits drains waiting requests in priority order rather than arrival order', async () => {
  limit({ maxConcurrent: 1, grabsPerDay: 1 });
  const q = queue();
  q.ask('block');
  q.ask('ambush', 'grab', AMBUSH);
  q.ask('press', 'grab', PRESS);
  await settle();
  limit({ grabsPerDay: 1 }); // pacing cleared while both downloads wait
  await pass(1_000);
  assert.deepEqual(q.names(), ['block', 'press']);
  assert.equal(q.failed.length, 1);
  assert.equal(q.failed[0].what, 'ambush');
});

test('a press that comes while others wait gets the next free turn, and so does an Ambush once it is pressed', async () => {
  limit({ maxConcurrent: 1 });
  const q = queue(), press = new AbortController();
  q.ask('first');
  q.ask('ambush 1', 'grab', AMBUSH); q.ask('ambush 2', 'grab', { what: 'ambush', pressed: press.signal });
  await settle();
  press.abort();
  q.sent[0].done();
  await settle();
  q.ask('press', 'grab', PRESS);
  q.sent[1].done();
  await settle();
  assert.deepEqual(q.names(), ['first', 'ambush 2', 'press']);
});

test('a stopped request leaves the line unsent and takes no turn', async () => {
  limit({ perMinute: 60 });
  const q = queue(), stop = new AbortController(), why = new Error('the list was left');
  q.ask('first'); q.ask('stopped', 'search', { what: 'page' }, { stop: stop.signal }); q.ask('next');
  await settle();
  stop.abort(why);
  await settle();
  assert.deepEqual(q.failed.map(f => [f.what, f.err]), [['stopped', why]]);
  await pass(1_000);
  assert.deepEqual(q.names(), ['first', 'next']);
});

test('a request waits at most its own time limit: then it is given up unsent, and takes no turn', async () => {
  limit({ maxConcurrent: 1 });
  const q = queue();
  q.ask('first'); q.ask('search'); q.ask('NZB', 'grab', AMBUSH, { timeoutMs: 30_000 });
  await pass(14_900);
  assert.equal(q.failed.length, 0);
  await pass(100);
  assert.deepEqual(q.failed.map(f => [f.what, f.at]), [['search', 15_000]]);
  assert.ok(q.failed[0].err instanceof NoTurnError);
  assert.equal(q.failed[0].err.code, 'ECONNABORTED', 'the search code knows a time-out by it');
  await pass(15_000);
  assert.deepEqual(q.failed.map(f => [f.what, f.at]), [['search', 15_000], ['NZB', 30_000]]);
  q.ask('next');
  q.sent[0].done();
  await settle();
  assert.deepEqual(q.names(), ['first', 'next']);
});

test('a changed number works at once, for those that wait too', async () => {
  limit({ perMinute: 1 });
  const q = queue();
  for (let i = 0; i < 6; i++) q.ask(`${i}`);
  await pass(2_000);
  assert.equal(q.sent.length, 1);
  limit({ burst: 4, perMinute: 1 });
  await pass(1_000);
  assert.equal(q.sent.length, 4, 'three more fit the burst');
  limit(undefined);
  await pass(1_000);
  assert.equal(q.sent.length, 6, 'without limits nobody waits');
});

test('downloads and searches take their turns together, also with the old switch still in the settings', async () => {
  const left = { searchesOnly: true }; // "Limit searches only", as settings saved before it went still hold it
  for (const [i, more] of [{}, left].entries()) {
    name = `Together ${i}`;
    limit({ burst: 2, perMinute: 60, ...more });
    const paced = queue();
    paced.ask('search'); paced.ask('NZB 1', 'grab', AMBUSH); paced.ask('NZB 2', 'grab', AMBUSH);
    await settle();
    assert.deepEqual(paced.names(), ['search', 'NZB 1'], 'the burst holds both');
    await pass(1_000);
    assert.deepEqual(paced.names(), ['search', 'NZB 1', 'NZB 2']);

    name = `Together at once ${i}`;
    limit({ maxConcurrent: 2, ...more });
    const few = queue();
    few.ask('NZB 1', 'grab', AMBUSH); few.ask('search 1'); few.ask('NZB 2', 'grab', AMBUSH); few.ask('search 2');
    await pass(5_000);
    assert.deepEqual(few.names(), ['NZB 1', 'search 1'], 'both count as under way');
    few.sent[1].done();
    await settle();
    assert.deepEqual(few.names(), ['NZB 1', 'search 1', 'NZB 2']);
    few.sent[0].done();
    await settle();
    assert.deepEqual(few.names(), ['NZB 1', 'search 1', 'NZB 2', 'search 2']);
  }
});

test('a slow line at one indexer holds up no other', async () => {
  limit({ perMinute: 1 }); limit(undefined, 'Free');
  const q = queue();
  q.ask('a'); q.ask('b'); q.ask('free', 'search', { what: 'page' }, { indexer: 'Free' });
  await settle();
  assert.deepEqual(q.names(), ['a', 'free']);
});

test('the log says how long a request waited, that it gave up, and nothing of one that did not wait', async () => {
  limit({ perMinute: 20 });
  const q = queue();
  const log = await captureLogs(async () => {
    q.ask('first'); q.ask('second'); q.ask('third', 'grab', PRESS, { timeoutMs: 2_000 });
    q.sent[0]?.done();
    await pass(6_000);
  });
  assert.deepEqual(log.split('\n').filter(l => l.startsWith('⏳')), [
    `⏳ ${name}: an NZB download was not sent, as no turn came in 2.0 s`,
    `⏳ ${name}: a search waited 3.0 s for its turn`]);
});

test('renaming an indexer carries its line along, while removing it keeps its bucket for Undo or re-adding', async () => {
  const renamed = `${name} Renamed`;
  limit({ perMinute: 1 });
  const q = queue();
  q.ask('first');
  await settle();
  assert.deepEqual(q.names(), ['first']);
  q.sent[0].done();

  updateIndexer(name, { name: renamed });
  q.ask('after rename', 'search', { what: 'page' }, { indexer: renamed });
  await settle();
  assert.deepEqual(q.names(), ['first'], 'renamed indexer keeps its used bucket and waits');

  // Adding a fresh indexer under the old name starts clean.
  addIndexer({ name, url: 'http://i/api', apiKey: 'k', rateLimits: { perMinute: 1 } });
  q.ask('fresh old name', 'search', { what: 'page' }, { indexer: name });
  await settle();
  assert.deepEqual(q.names(), ['first', 'fresh old name']);
  q.sent[1].done();

  // Removing and Undo keeps the bucket full; deleting and re-adding the same name does too.
  const { undo } = removeIndexer(name);
  assert.equal(restoreIndexer(undo!).ok, true);
  q.ask('after undo', 'search', { what: 'page' }, { indexer: name });
  await settle();
  assert.deepEqual(q.names(), ['first', 'fresh old name'], 'Undo does not empty the bucket');

  deleteIndexer(name);
  addIndexer({ name, url: 'http://i/api', apiKey: 'k', rateLimits: { perMinute: 1 } });
  q.ask('after re-add', 'search', { what: 'page' }, { indexer: name });
  await settle();
  assert.deepEqual(q.names(), ['first', 'fresh old name'], 're-adding the same name does not empty the bucket');
});
