// Late Sources (src/play/lateSources.ts): where each goes.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placesOf } from '../../src/play/lateSources.ts';
import type { RegenerationCandidate } from '../../src/play/types.ts';

const c = (title: string) => ({ nzbUrl: `http://x/${title}`, title, indexerName: 'One', flow: 'sure' }) as RegenerationCandidate;

test('each Source has its place in the whole list; one it does not hold has none', () => {
  const place = placesOf([c('a'), c('b')]);
  assert.deepEqual([place(c('a')), place(c('b')), place(c('z'))], [0, 1, -1]);
});
