// The Hunt's waiting rule (Gemini), where it meets library hits, maybes and several stuck Sources;
// the rule itself is tested through a press (tests/integration/parity-stuck-nzb.mjs).
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Walk, type WalkDecision } from '../../src/play/walk.ts';
import { isGemini } from '../../src/play/gemini.ts';

/** A Walk over `size` Sources, all walked at once. `gemini`: the pairs [ready, above] that are Geminis. */
function walkOver(size: number, { gemini = [], hits = {}, maybes = [], last = [] }: { gemini?: [number, number][]; hits?: Record<number, string>; maybes?: number[]; last?: number[] } = {}) {
  const walk = new Walk({
    size, inFlight: size, isDead: () => false, indexersOf: () => ['NinjaCentral'],
    hits: new Map(Object.entries(hits).map(([i, p]) => [Number(i), p])),
    isMaybe: i => maybes.includes(i),
    isListedLast: i => last.includes(i),
    isGemini: (ready, above) => gemini.some(([r, a]) => r === ready && a === above),
  });
  const healthy = (index: number) => { walk.on({ type: 'grabbed', index }); return kinds(walk.on({ type: 'checked', index, verdict: 'healthy' })); };
  return { walk, healthy, start: kinds(walk.start()) };
}
const kinds = (ds: WalkDecision[]) => ds.map(d => ('index' in d ? `${d.type} ${d.index}` : d.type));

test('a library hit below a stuck Source plays at once when it is its Gemini', () => {
  assert.deepEqual(walkOver(2, { gemini: [[1, 0]], hits: { 1: '/v/b.mkv' } }).start, ['grab 0', 'settle 1']);
});

test('a worse library hit below a stuck Source plays once that NZB is slow', () => {
  const { walk, start } = walkOver(2, { hits: { 1: '/v/b.mkv' } });
  assert.deepEqual(start, ['grab 0', 'park 1']);
  assert.deepEqual(kinds(walk.on({ type: 'slow', index: 0 })), ['settle 1']);
});

test('a library hit waits while a Gemini below it is prepared: one Source plays', () => {
  const { walk, healthy } = walkOver(3, { gemini: [[2, 0], [2, 1]], hits: { 1: '/v/b.mkv' } });
  assert.deepEqual(healthy(2), ['prepare 2']);
  assert.deepEqual(kinds(walk.on({ type: 'slow', index: 0 })), []);
  assert.equal(kinds(walk.on({ type: 'prepared', index: 2, videoPath: '/v/c.mkv' }))[0], 'settle 2');
});

test('a ready maybe waits for a sure Source however slow its NZB, and plays when that fails', () => {
  const { walk, healthy } = walkOver(2, { gemini: [[1, 0]], maybes: [1] });
  assert.deepEqual(healthy(1), []);
  assert.deepEqual(kinds(walk.on({ type: 'slow', index: 0 })), [], 'sure before maybe stays');
  assert.deepEqual(kinds(walk.on({ type: 'grabFailed', index: 0, badSource: false, refused: [] })), ['prepare 1']);
});

test('a ready Source must be the Gemini of every Source still to come above it', () => {
  const { walk, healthy } = walkOver(3, { gemini: [[2, 1]] });
  assert.deepEqual(healthy(2), [], 'no Gemini of the first');
  assert.deepEqual(kinds(walk.on({ type: 'slow', index: 0 })), ['prepare 2']);
});

test('a better Source whose NZB came is waited for while it is checked', () => {
  const { walk, healthy } = walkOver(2);
  walk.on({ type: 'slow', index: 0 });
  walk.on({ type: 'grabbed', index: 0 });
  assert.deepEqual(healthy(1), [], 'its check is under way');
  assert.deepEqual(kinds(walk.on({ type: 'checked', index: 0, verdict: 'healthy' })), ['prepare 0']);
});

test('when the Gemini played first fails, the Source that came meanwhile plays', () => {
  const { walk, healthy } = walkOver(2, { gemini: [[1, 0]] });
  assert.deepEqual(healthy(1), ['prepare 1']);
  assert.deepEqual(healthy(0), [], 'one at a time');
  assert.deepEqual(kinds(walk.on({ type: 'prepareFailed', index: 1, badSource: false })), ['prepare 0']);
});

test('a pack the remake filter lists last waits for a Source not so marked, however slow its NZB, and plays when that fails', () => {
  const { walk, healthy } = walkOver(2, { gemini: [[1, 0]], last: [1] });
  assert.deepEqual(healthy(1), [], 'no Gemini');
  assert.deepEqual(kinds(walk.on({ type: 'slow', index: 0 })), [], 'no 15 s');
  assert.deepEqual(kinds(walk.on({ type: 'grabFailed', index: 0, badSource: false, refused: [] })), ['prepare 1']);
});

test('between two packs listed last the waiting rule is the usual one', () => {
  assert.deepEqual(walkOver(2, { gemini: [[1, 0]], last: [0, 1] }).healthy(1), ['prepare 1']);
});

test('a Gemini of the stuck Source waits behind a ready one it is no Gemini of, which plays at 15 s', () => {
  const { walk, healthy } = walkOver(3, { gemini: [[2, 0]] });
  assert.deepEqual(healthy(1), []);
  assert.deepEqual(healthy(2), [], 'it does not pass the second');
  assert.deepEqual(kinds(walk.on({ type: 'slow', index: 0 })), ['prepare 1']);
});

test('a hand-over says which Sources it went before, and why', () => {
  const { walk } = walkOver(3, { gemini: [[2, 1]] });
  walk.on({ type: 'slow', index: 0 });
  walk.on({ type: 'grabbed', index: 2 });
  assert.deepEqual(walk.on({ type: 'checked', index: 2, verdict: 'healthy' }),
    [{ type: 'prepare', index: 2, before: [{ index: 0, why: 'slow' }, { index: 1, why: 'gemini' }] }]);
});

test('a file of several episodes is as big as its share for one episode', () => {
  const source = (title: string, size: number, episodeSize?: number) => ({ nzbUrl: title, title, indexerName: 'Parity', size, ...(episodeSize ? { episodeSize } : {}) });
  const above = source('Show.S04E29.1080p.WEB-DL.DDP2.0.H.264-ONE', 3e9);
  const run = 'Show.S04E28E29E30.1080p.WEB-DL.DDP2.0.H.264-THREE';
  assert.equal(isGemini(source(run, 3e9, 1e9), above), false, '1 GB an episode is worse than 3 GB');
  assert.equal(isGemini(source(run, 9e9, 3e9), above), true);
});
