// The Head start: a config that saved the old default `whenToResolve: 'on-tile-selection'` gets the
// Head start once ('on-results'); a later choice of 'on-tile-selection' stays. The whole path (config on disk →
// startup migration → /api/config) is INT-BACKEND-SETTING-001.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateToHeadStart } from '../../src/config/headStartMigration.ts';

test('an old config on the old default moves to the Head start, once', () => {
  const c: Record<string, unknown> = { play: { enabled: true, whenToResolve: 'on-tile-selection' } };
  assert.equal(migrateToHeadStart(c), true);
  assert.deepEqual(c, { play: { enabled: true, whenToResolve: 'on-results' }, headStartMigrated: true });
  (c.play as Record<string, unknown>).whenToResolve = 'on-tile-selection'; // a later choice
  assert.equal(migrateToHeadStart(c), false);
  assert.equal((c.play as Record<string, unknown>).whenToResolve, 'on-tile-selection');
});

test('a config already on the Head start, or with no Regeneration settings, is only marked', () => {
  const on: Record<string, unknown> = { play: { whenToResolve: 'on-results' } };
  assert.equal(migrateToHeadStart(on), true);
  assert.deepEqual(on, { play: { whenToResolve: 'on-results' }, headStartMigrated: true });
  const none: Record<string, unknown> = {};
  assert.equal(migrateToHeadStart(none), true);
  assert.deepEqual(none, { headStartMigrated: true });
});
