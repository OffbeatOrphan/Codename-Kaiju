// Tries that overlap: one that turns out to be no guess takes back its own wait, never one a wrong try began meanwhile.
// The waits themselves are asked of the real server by tests/integration/sign-in.mjs.
// Run: node --import tsx --test tests/unit/guesses.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request } from 'express';
import { createGuesses } from '../../src/auth/guesses.ts';

const req = { headers: {}, socket: { remoteAddress: '192.0.2.1' } } as unknown as Request;

test('a try that was no guess leaves the wait a wrong one began', () => {
  let now = 0;
  const guesses = createGuesses(() => now);
  for (let i = 0; i < 4; i++) guesses.begin(req).wrong();
  const slow = guesses.begin(req);
  now += 1001;
  assert.equal(guesses.begin(req).wrong(), 2);
  slow.none();
  assert.equal(guesses.begin(req).wait, 2);
});

test('a try that was no guess, alone, leaves nothing to wait for', () => {
  const guesses = createGuesses(() => 0);
  for (let i = 0; i < 4; i++) guesses.begin(req).wrong();
  guesses.begin(req).none();
  assert.equal(guesses.begin(req).wait, 0);
});
