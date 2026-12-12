// The Walk and the name lookup at play: an odd name the lookup gives for the title asked for, before its grab, is
// sure from then on (`madeSure`): a healthy maybe waits for it, as for any sure Source, and it goes first. The adapter's
// side (the lookup before the grab) is tested through a press in tests/integration/odd-names.mjs.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Walk, type WalkDecision } from '../../src/play/walk.ts';

/** A Walk over two maybes (the list's maybe, then the unsure odd name, as the Hunt orders them), both walked at once. */
function twoMaybes() {
  return new Walk({
    size: 2, inFlight: 2, isDead: () => false, indexersOf: () => ['NinjaCentral'], hits: new Map(), isMaybe: () => true,
  });
}
const kinds = (ds: WalkDecision[]) => ds.map(d => ('index' in d ? `${d.type} ${d.index}` : d.type));
const healthy = (walk: Walk, index: number) => { walk.on({ type: 'grabbed', index }); return walk.on({ type: 'checked', index, verdict: 'healthy' }); };

test('an odd name the lookup makes sure before its grab goes before a healthy maybe above it', () => {
  const walk = twoMaybes();
  assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1']);
  assert.deepEqual(kinds(walk.on({ type: 'madeSure', index: 1 })), []);
  assert.deepEqual(kinds(healthy(walk, 0)), [], 'the maybe waits for the sure Source still checked');
  assert.deepEqual(kinds(healthy(walk, 1)), ['prepare 1'], 'the odd name, sure now, goes first');
});

test('without it the first healthy maybe plays, as before', () => {
  const walk = twoMaybes();
  walk.start();
  assert.deepEqual(kinds(healthy(walk, 0)), ['prepare 0']);
});
