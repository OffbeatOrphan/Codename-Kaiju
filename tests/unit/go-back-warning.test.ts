// What Go back loses, shown in the confirmation dialog while a video plays.
// Run: node --import tsx --test tests/unit/go-back-warning.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { goBackLoses } from '../../ui/src/app/version/goBackWarning.ts';

test('goBackLoses states what settings are lost and composes extra notices cleanly', () => {
  assert.equal(
    goBackLoses('0.9.5'),
    'Settings changed since the update to 0.9.5 are lost.',
  );
  assert.equal(
    goBackLoses('0.9.5', 'Install links go back too.'),
    'Settings changed since the update to 0.9.5 are lost. Install links go back too.',
  );
  assert.equal(
    goBackLoses('0.9.5', null),
    'Settings changed since the update to 0.9.5 are lost.',
  );
});
