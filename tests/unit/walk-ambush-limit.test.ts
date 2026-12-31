// An Ambush downloads at most so many NZBs from each indexer before a press (WalkLimits.hold): the Walk's side of it. An
// indexer at its number is passed by, not refused: a Release waiting for it has not failed, no backup indexer is asked
// because of it, nothing that would go after it plays, and the hunt ends `held`. A press lifts the number, and a hunt
// still under way goes on. The grab's side is tested in release-grab.test.ts, the whole through the stream list and a
// press in hunt-order-and-backups.test.ts.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/walk-ambush-limit.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Walk, WalkLimits, WALK_MAX_GRABS, type WalkDecision, type WalkOptions } from '../../src/play/walk.ts';

const kinds = (ds: WalkDecision[]) => ds.map(d => ('index' in d ? `${d.type} ${d.index}` : 'end' in d ? `${d.type} ${d.end}` : d.type));

/** A Walk over Releases given by the indexers each is on, with a stand-in for the grab: `run` takes the Walk's grabs from
 *  the first indexer that may be asked, as grabRelease does, and tells the Walk of one nobody may be asked for. */
function ambush(on: string[][], { most = 3, maybes = [], ...more }: { most?: number; maybes?: number[] } & Partial<WalkOptions> = {}) {
  const limits = new WalkLimits();
  limits.hold(() => most);
  const asked: string[] = [];
  const free = (i: number) => on[i].find(x => !limits.skips(x) && !limits.isFull(x));
  const walk = new Walk({
    size: on.length, inFlight: 3, isDead: () => false, indexersOf: i => on[i], hits: new Map(), limits,
    isHeld: i => free(i) === undefined && on[i].some(x => !limits.skips(x)),
    isMaybe: i => maybes.includes(i), ...more,
  });
  const run = (ds: WalkDecision[]): string[] => {
    const out = kinds(ds);
    for (const d of ds) {
      if (d.type !== 'grab') continue;
      const from = free(d.index);
      if (from) { limits.downloads(from); asked.push(`${d.index} ${from}`); }
      else out.push(...run(walk.on({ type: 'grabFailed', index: d.index, badSource: false, refused: [], left: on[d.index], held: true })));
    }
    return out;
  };
  const gone = (index: number) => run(walk.on({ type: 'grabFailed', index, badSource: true, refused: [] }));
  const healthy = (index: number) => { run(walk.on({ type: 'grabbed', index })); return run(walk.on({ type: 'checked', index, verdict: 'healthy' })); };
  const press = () => { limits.lift(); return run(walk.on({ type: 'pressed' })); };
  return { walk, limits, asked, run, gone, healthy, press };
}
const only = (n: number, indexer = 'A') => Array.from({ length: n }, () => [indexer]);

test('every Source gone on one indexer: 3 downloads, then the Ambush ends held, with no failure and no backup asked', () => {
  const a = ambush(only(10), { backups: true });
  a.run(a.walk.start());
  const said = [0, 1, 2].flatMap(i => a.gone(i));
  assert.deepEqual(a.asked, ['0 A', '1 A', '2 A']);
  assert.deepEqual(said, ['markDead 0', 'markDead 1', 'markDead 2', 'settleNone held']);
  assert.equal(a.walk.done, true);
  assert.equal(a.limits.grabCount, 3, 'a Release passed by is no download');
});

test('an indexer at its number is passed by: the Releases another indexer has are taken from it', () => {
  const a = ambush([...only(4), ['A', 'B'], ['B']], { inFlight: 1 });
  a.run(a.walk.start());
  for (const i of [0, 1, 2]) a.gone(i);
  a.gone(4);
  assert.deepEqual(a.asked, ['0 A', '1 A', '2 A', '4 B', '5 B']);
  a.healthy(5);
  assert.deepEqual(kinds(a.walk.on({ type: 'prepared', index: 5, videoPath: '/v.mkv' })), ['settle 5']);
});

test('two grabs decided at once with one download left: the second waits, and is no grab of the 30', () => {
  const a = ambush(only(4), { most: 1, inFlight: 2 });
  a.run(a.walk.start());
  assert.deepEqual(a.asked, ['0 A']);
  assert.equal(a.limits.grabCount, 1);
  assert.deepEqual(a.gone(0), ['markDead 0', 'settleNone held']);
  assert.equal(a.walk.failedCount, 1, 'the one that waits has not failed');
});

test('a press lifts the number for a hunt under way, which goes on from where it was, in list order', () => {
  const a = ambush(only(10));
  a.run(a.walk.start());
  a.gone(0);
  assert.deepEqual(a.asked, ['0 A', '1 A', '2 A']);
  assert.deepEqual(a.press(), ['grab 3']);
  a.gone(1);
  assert.deepEqual(a.asked.slice(3), ['3 A', '4 A']);
  assert.equal(a.limits.grabCount, 5, 'what the Ambush downloaded counts');
});

test('after a press the 30 are the Ambush\'s and the press\'s together', () => {
  const a = ambush(only(40), { inFlight: 1 });
  a.run(a.walk.start());
  a.press();
  let last: string[] = [];
  for (let i = 0; i < WALK_MAX_GRABS; i++) last = a.gone(i);
  assert.equal(a.asked.length, WALK_MAX_GRABS);
  assert.deepEqual(last.slice(-2), ['ceiling', 'settleNone ceiling']);
});

test('an ended Ambush does not begin again by a press on it: its press begins a hunt with the same limits', () => {
  const a = ambush(only(5));
  a.run(a.walk.start());
  for (const i of [0, 1, 2]) a.gone(i);
  assert.deepEqual(a.press(), []);
  const next = new Walk({ size: 5, inFlight: 3, isDead: i => i < 3, indexersOf: () => ['A'], hits: new Map(), limits: a.limits });
  assert.deepEqual(kinds(next.start()), ['grab 3', 'grab 4']);
  assert.equal(a.limits.grabCount, 5);
});

test('while a slower indexer is still to answer the Ambush waits for its Sources, and ends when they are in', () => {
  const a = ambush(only(4), { open: true });
  a.run(a.walk.start());
  assert.deepEqual([0, 1, 2].flatMap(i => a.gone(i)), ['markDead 0', 'markDead 1', 'markDead 2']);
  assert.deepEqual(kinds(a.walk.on({ type: 'closed' })), ['settleNone held']);
});

test('every sure Source failed and none waits: the backups are asked before a press too', () => {
  const a = ambush(only(3), { backups: true });
  a.run(a.walk.start());
  assert.deepEqual([0, 1, 2].flatMap(i => a.gone(i)).at(-1), 'askBackups');
});

test('a healthy maybe does not play while a sure Source waits for its indexer; after a press the sure one is taken', () => {
  const a = ambush([...only(4), ['B']], { maybes: [4], inFlight: 4 });
  a.run(a.walk.start());
  for (const i of [0, 1, 2]) a.gone(i);
  assert.deepEqual(a.asked, ['0 A', '1 A', '2 A', '4 B']);
  assert.deepEqual(a.healthy(4), ['settleNone held'], 'the Ambush ends with the maybe kept back');

  const b = ambush([...only(4), ['B']], { maybes: [4], inFlight: 4 });
  b.run(b.walk.start());
  for (const i of [0, 1]) b.gone(i);
  assert.deepEqual(b.healthy(4), [], 'a sure Source is still checked');
  assert.deepEqual(b.press(), ['grab 3']);
});

test('a maybe the check proves sure plays though a sure Source waits, as any sure one below a passed-by one does', () => {
  const a = ambush([...only(4), ['B']], { maybes: [4], inFlight: 4 });
  a.run(a.walk.start());
  for (const i of [0, 1, 2]) a.gone(i);
  a.walk.on({ type: 'grabbed', index: 4 });
  assert.deepEqual(kinds(a.walk.on({ type: 'checked', index: 4, verdict: 'healthy', sure: true })), ['prepare 4']);
});

test('a library hit that is a maybe waits for a sure Source that waits for its indexer', () => {
  const a = ambush([...only(4), ['A']], { maybes: [4], hits: new Map([[4, '/v/lib.mkv']]) });
  a.run(a.walk.start());
  assert.deepEqual([0, 1, 2].flatMap(i => a.gone(i)), ['markDead 0', 'park 4', 'markDead 1', 'markDead 2', 'settleNone held']);
});

test('after a press the sure Source that waited is grabbed before a library hit that is a maybe plays', () => {
  const a = ambush([...only(4), ['A']], { maybes: [4], hits: new Map([[4, '/v/lib.mkv']]) });
  a.run(a.walk.start());
  assert.deepEqual(a.gone(0), ['markDead 0', 'park 4']);
  for (const index of [1, 2]) a.walk.on({ type: 'grabbed', index });
  assert.deepEqual(a.press(), ['grab 3'], 'the hit leaves it its place in the hunt');
  assert.deepEqual(a.gone(3), ['markDead 3', 'settle 4']);
});

test('after a press with no grab left the library hit plays, though a sure Source waited', () => {
  const a = ambush([...only(4), ['A']], { maybes: [4], hits: new Map([[4, '/v/lib.mkv']]) });
  while (a.limits.grabCount < WALK_MAX_GRABS - 3) a.limits.grab();
  a.run(a.walk.start());
  a.gone(0);
  for (const index of [1, 2]) a.walk.on({ type: 'grabbed', index });
  assert.deepEqual(a.press(), ['ceiling', 'settle 4']);
});

test('a Source clearly too short does not play while another waits for its indexer', () => {
  const a = ambush([['A'], ['B'], ['A']], { most: 1, length: 6000 });
  a.run(a.walk.start());
  a.walk.on({ type: 'grabbed', index: 0 });
  a.walk.on({ type: 'grabbed', index: 1 });
  a.walk.on({ type: 'checked', index: 0, verdict: 'healthy', length: 5000 });
  a.walk.on({ type: 'checked', index: 1, verdict: 'blocked', length: 6000 });
  assert.equal(a.walk.goesLast(0, 5000), true);
  assert.equal(a.walk.on({ type: 'tooShort', index: 0, length: 5000 }).some(d => d.type === 'prepare'), false);
  assert.equal(a.walk.done, true, 'held');
});

test('an indexer that refused is not one at its number: with no other Release waiting the hunt has run out', () => {
  const a = ambush(only(3), { inFlight: 1 });
  a.run(a.walk.start());
  assert.deepEqual(a.run(a.walk.on({ type: 'grabFailed', index: 0, badSource: false, refused: ['A'], left: ['A'] })), ['skipIndexer', 'settleNone ran-out']);
});

test('0 or no hold: no number, as before', () => {
  const a = ambush(only(9), { most: Infinity });
  a.run(a.walk.start());
  for (let i = 0; i < 6; i++) a.gone(i);
  assert.equal(a.asked.length, 9);
  const limits = new WalkLimits();
  for (let i = 0; i < 9; i++) limits.downloads('A');
  assert.equal(limits.isFull('A'), false);
});

test('a new showing starts at 0, and an indexer reaching its number is said once', () => {
  const limits = new WalkLimits();
  limits.hold(() => 2);
  assert.deepEqual([limits.downloads('A'), limits.downloads('A')], [false, true]);
  assert.equal(limits.isFull('A'), true);
  limits.renew();
  assert.equal(limits.isFull('A'), false);
});
