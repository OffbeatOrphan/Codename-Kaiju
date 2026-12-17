// What a release name gives is read once and kept (src/utils/keptByName.ts), in a bounded store.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keptByName } from '../../src/utils/keptByName.ts';

test('a name is read once; past the most names kept, the oldest is read again', () => {
  const read: string[] = [];
  const of = keptByName(name => { read.push(name); return { name }; }, 2);
  assert.equal(of('a'), of('a'), 'the same answer');
  of('b'); of('c'); // 'a' goes
  of('b');
  assert.deepEqual(read, ['a', 'b', 'c']);
  of('a');
  assert.deepEqual(read, ['a', 'b', 'c', 'a']);
});
