// The Walk as part of a showing: its limits shared with a clicked entry's grab, and what a hunt that was stopped still
// does: a player that left lets the copy being prepared finish, and a bad Source is marked dead however late it fails.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/walk-showing.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWaitedOn, showingOf } from '../../src/play/showing.ts';
import { Walk, WalkLimits, WALK_MAX_GRABS, type WalkOptions } from '../../src/play/walk.ts';

const walkOf = (more: Partial<WalkOptions> = {}) => new Walk({
  size: 4, inFlight: 2, isDead: () => false, indexersOf: () => ['Main'], hits: new Map(), ...more,
});

test('a clicked entry\'s grab and its hunt count against one limit of 30', () => {
  const limits = new WalkLimits();
  for (let i = 0; i < WALK_MAX_GRABS - 1; i++) limits.grab();
  const walk = walkOf({ limits });
  assert.deepEqual(walk.start().filter(d => d.type === 'grab').map(d => d.index), [0], 'the one grab left');
  assert.equal(limits.grabCount, WALK_MAX_GRABS);
});

test('an indexer that refused the clicked entry is not asked by its hunt', () => {
  const limits = new WalkLimits();
  limits.refused('Main');
  assert.deepEqual(walkOf({ limits }).start(), [{ type: 'settleNone', end: 'ran-out' }]);
});

const preparing = () => {
  const walk = walkOf();
  walk.start();
  walk.on({ type: 'grabbed', index: 0 });
  assert.deepEqual(walk.on({ type: 'checked', index: 0, verdict: 'healthy' }).map(d => d.type), ['prepare']);
  return walk;
};

test('the player left: the copy being prepared finishes and is the hunt\'s, and nothing new starts', () => {
  const walk = preparing();
  assert.deepEqual(walk.on({ type: 'stop', finish: true }), []);
  assert.equal(walk.done, false, 'it waits for the copy');
  assert.deepEqual(walk.on({ type: 'grabFailed', index: 1, badSource: false, refused: [] }), [], 'no next Source');
  assert.deepEqual(walk.on({ type: 'prepared', index: 0, videoPath: '/f.mkv' }), [{ type: 'settle', index: 0, via: 'prepare' }]);
  assert.equal(walk.done, true);
});

test('the player left and the copy being prepared fails: marked dead, and the hunt ends as stopped', () => {
  const walk = preparing();
  walk.on({ type: 'stop', finish: true });
  assert.deepEqual(walk.on({ type: 'prepareFailed', index: 0, badSource: true }), [
    { type: 'markDead', index: 0, cause: 'prepare' }, { type: 'settleNone', end: 'stopped' }]);
  assert.equal(walk.done, true);
});

test('the player left with nothing being prepared: the hunt ends at once', () => {
  const walk = walkOf();
  walk.start();
  assert.deepEqual(walk.on({ type: 'stop', finish: true }), [{ type: 'settleNone', end: 'stopped' }]);
  assert.equal(walk.done, true);
});

test('a Source that fails for its own reason after the hunt was stopped is marked dead, and one that was refused is not', () => {
  const walk = walkOf({ inFlight: 3 });
  walk.start();
  walk.on({ type: 'grabbed', index: 0 });
  walk.on({ type: 'stop' });
  assert.deepEqual(walk.on({ type: 'checked', index: 0, verdict: 'blocked' }), [{ type: 'markDead', index: 0, cause: 'check' }]);
  assert.deepEqual(walk.on({ type: 'grabFailed', index: 1, badSource: true, refused: [] }), [{ type: 'markDead', index: 1, cause: 'grab' }]);
  assert.deepEqual(walk.on({ type: 'grabFailed', index: 2, badSource: false, refused: ['Main'] }), []);
});

test('the clicked Source is slow: the hunt waits for it no longer, and the healthy one below it is handed over', () => {
  const walk = walkOf();
  walk.start();
  walk.on({ type: 'grabbed', index: 0 });
  walk.on({ type: 'grabbed', index: 1 });
  assert.deepEqual(walk.on({ type: 'checked', index: 1, verdict: 'healthy' }), [], 'it waits for the one above');
  assert.deepEqual(walk.on({ type: 'passBy', index: 0 }).filter(d => d.type === 'prepare'), [{ type: 'prepare', index: 1 }]);
  assert.deepEqual(walk.on({ type: 'checked', index: 0, verdict: 'blocked' }).filter(d => d.type === 'markDead'), [{ type: 'markDead', index: 0, cause: 'check' }], 'a bad one is still marked');
});

test('the clicked Source is slow and every other one fails: the hunt ends with nothing, its press waits on', () => {
  const walk = walkOf({ size: 2 });
  walk.start();
  walk.on({ type: 'grabbed', index: 0 });
  walk.on({ type: 'passBy', index: 0 });
  walk.on({ type: 'grabbed', index: 1 });
  const ended = walk.on({ type: 'checked', index: 1, verdict: 'blocked' });
  assert.deepEqual(ended.filter(d => d.type === 'settleNone'), [{ type: 'settleNone', end: 'ran-out' }]);
  assert.equal(ended.some(d => d.type === 'cancel'), false, 'the clicked one is not cancelled');
});

const MINUTE = 60_000;
/** A press that used one download and was answered with a self-redirect, and the showing it belongs to. */
const redirected = (key: string) => {
  const showing = showingOf(key);
  const request = {};
  showing.opened(request, { fresh: true, ci: 0 });
  showing.begin();
  showing.limits.grab();
  showing.redirected(request);
};

test('a player that did not follow its self-redirect for 10 minutes has left: the next press has new limits', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const [minutes, grabs] of [[9, 1], [11, 0]] as const) {
    const key = `press after ${minutes}`;
    redirected(key);
    t.mock.timers.tick(minutes * MINUTE);
    const showing = showingOf(key);
    showing.opened({}, { fresh: true, ci: 0 });
    showing.begin();
    assert.equal(showing.limits.grabCount, grabs, key);
  }
});

test('a player that follows its self-redirect late goes on with the limits it had', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  redirected('late');
  t.mock.timers.tick(11 * MINUTE);
  const showing = showingOf('late');
  showing.opened({}, { fresh: false, ci: 0 });
  showing.begin();
  assert.equal(showing.limits.grabCount, 1);
});

test('an Ambush keeps no press waiting whose player left, and has new limits, which the next press goes on with', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  redirected('ambush');
  t.mock.timers.tick(6 * MINUTE);
  showingOf('ambush').ambushed();
  assert.equal(isWaitedOn('ambush'), true, 'its player may still come');
  assert.equal(showingOf('ambush').limits.grabCount, 1);
  t.mock.timers.tick(5 * MINUTE);
  assert.equal(isWaitedOn('ambush'), false, '11 minutes after the self-redirect');
  const showing = showingOf('ambush');
  showing.ambushed();
  assert.equal(showing.limits.grabCount, 0);
  showing.limits.grab();
  showing.opened({}, { fresh: true, ci: 0 });
  showing.begin();
  assert.equal(showing.limits.grabCount, 1);
});
