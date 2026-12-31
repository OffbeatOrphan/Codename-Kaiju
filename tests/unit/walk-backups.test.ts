// The Walk's ask of the backup indexers when every sure Source fails (Hunt): when the
// title's backups were not needed, a Walk with no sure Source left and none still to come asks them once, holds a
// healthy maybe while their answer is out, and walks their sure Sources before the maybes. The adapter's side (the ask
// itself, through Kaiju Search) is tested through the stream list and a press in tests/integration/backup-on-failure.mjs.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Walk, type WalkDecision } from '../../src/play/walk.ts';

/** A Walk over `flows` (each Source's Search Flow mark, in Walk order), from one indexer, none dead, no library hit.
 *  `backups`: the backups were not needed and may be asked; `open`: a slower indexer is still to answer. */
function walkOver(flows: ('sure' | 'maybe')[], inFlight: number, { backups = true, open = false } = {}) {
  const marks = [...flows];
  const walk = new Walk({
    size: marks.length, inFlight, open, backups,
    isDead: () => false, indexersOf: () => ['NinjaCentral'], hits: new Map(),
    isMaybe: index => marks[index] === 'maybe',
  });
  /** Late Sources put in the list at `at`, as the adapter does. */
  const insert = (at: number, late: ('sure' | 'maybe')[]) => { marks.splice(at, 0, ...late); return walk.on({ type: 'more', at, count: late.length }); };
  return { walk, insert };
}
const kinds = (ds: WalkDecision[]) => ds.map(d => ('index' in d ? `${d.type} ${d.index}` : 'end' in d ? `${d.type} ${d.end}` : d.type));
const blocked = (walk: Walk, index: number) => { walk.on({ type: 'grabbed', index }); return walk.on({ type: 'checked', index, verdict: 'blocked' }); };
const healthy = (walk: Walk, index: number) => { walk.on({ type: 'grabbed', index }); return walk.on({ type: 'checked', index, verdict: 'healthy' }); };

test('every sure Source fails: the backups are asked once, the healthy maybe held, and their sure Source plays', () => {
  const { walk, insert } = walkOver(['sure', 'sure', 'maybe'], 3);
  assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1', 'grab 2']);
  assert.deepEqual(kinds(healthy(walk, 2)), [], 'a sure Source is still checked: the maybe waits');
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0']);
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'askBackups'], 'no sure Source left: the backups are asked');

  // The adapter puts their sure Source after what the Walk reached and before the maybes it has not: here the end.
  assert.deepEqual(kinds(insert(3, ['sure'])), ['grab 3'], 'the healthy maybe is still held');
  assert.deepEqual(kinds(walk.on({ type: 'closed' })), [], 'the backup\'s sure Source is still checked');
  assert.deepEqual(kinds(healthy(walk, 3)), ['prepare 3'], 'the backup\'s sure Source goes before the maybe');
  assert.deepEqual(kinds(walk.on({ type: 'prepared', index: 3, videoPath: '/v/b.mkv' })), ['settle 3']);
});

test('the backups find nothing: once their answer is in, the maybe plays', () => {
  const { walk } = walkOver(['sure', 'maybe'], 2);
  walk.start();
  healthy(walk, 1);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'askBackups']);
  assert.deepEqual(kinds(walk.on({ type: 'closed' })), ['prepare 1']);
});

test('the backups are asked once: after their Sources fail too, the Walk ends', () => {
  const { walk, insert } = walkOver(['sure'], 1);
  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'askBackups']);
  insert(1, ['sure']);
  walk.on({ type: 'closed' });
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'settleNone ran-out'], 'no second ask');
});

test('a sure Source plays: the backups are never asked', () => {
  const { walk } = walkOver(['sure', 'maybe'], 2);
  const all = [...walk.start(), ...healthy(walk, 1), ...healthy(walk, 0), ...walk.on({ type: 'prepared', index: 0, videoPath: '/v/a.mkv' })];
  assert.ok(!kinds(all).includes('askBackups'), kinds(all).join(', '));
});

test('a sure Source not reached yet: no ask until it fails too', () => {
  const { walk } = walkOver(['sure', 'sure', 'maybe'], 1);
  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 1'], 'the next sure Source is walked');
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 2', 'askBackups']);
});

test('while a slower indexer is still to answer the backups wait: a sure Source may still come', () => {
  const { walk } = walkOver(['sure'], 1, { open: true });
  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0'], 'no ask while the list is open');
  assert.deepEqual(kinds(walk.on({ type: 'closed' })), ['askBackups'], 'the list whole and nothing sure in it: the backups');
});

test('no backups to ask (asked already by Kaiju Search, none, or all): the Walk plays the maybe as before', () => {
  const { walk } = walkOver(['sure', 'maybe'], 2, { backups: false });
  walk.start();
  healthy(walk, 1);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'prepare 1']);
});

test('a Backup after them is left: when their Sources fail too it is asked as well, and then none', () => {
  const { walk } = walkOver(['sure', 'maybe'], 2);
  walk.start();
  healthy(walk, 1);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'askBackups']);
  assert.deepEqual(kinds(walk.on({ type: 'closed', backups: true })), ['askBackups'], 'nothing came: the next at once');
  assert.deepEqual(kinds(walk.on({ type: 'closed', backups: false })), ['prepare 1'], 'none left: the maybe plays');
});
