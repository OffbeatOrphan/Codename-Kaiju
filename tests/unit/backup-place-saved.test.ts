// An indexer's place among the backups through the real server: Main, Backup 1, Backup 2 and so on, saved at once without
// asking the indexer, shown in the table, kept through Remove and Undo and by a start from a copy of the settings file,
// which is what a backup and its restore are.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/backup-place-saved.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startReactorServer } from './reactor-server.ts';

const PLACE = '/api/indexers/Mine/backup';
/** Switched off, so that the table asks nothing. */
const settings = (more = {}) => ({ indexers: [{ name: 'Mine', url: 'http://127.0.0.1:9/api', apiKey: 'synthetic-key', enabled: false, local: true, ...more }], healthChecks: { providers: [] } });
const start = async (signal: AbortSignal, config: Record<string, unknown>) => {
  const server = await startReactorServer(signal, { ok: true }, { config });
  await server.says(/Codename: Kaiju is running!/);
  await server.signUp();
  const kept = () => { const { backup, backupLevel } = server.saved().indexers[0]; return { backup, backupLevel }; };
  const shown = async () => (await server.api('GET', '/api/indexers/table')).indexers[0].backupPlace;
  return { ...server, kept, shown };
};

test('the place is saved, shown, and outlives Remove, Undo and a restore; Backup 1 and Main hold no level', { timeout: 90_000 }, async (t) => {
  const first = await start(t.signal, settings());
  let copy: Record<string, any>;
  try {
    assert.equal(await first.shown(), 0, 'Main by default');
    for (const [place, kept] of [
      [1, { backup: true, backupLevel: undefined }],
      [3, { backup: true, backupLevel: 3 }],
      [1, { backup: true, backupLevel: undefined }],
      [2, { backup: true, backupLevel: 2 }],
      [0, { backup: false, backupLevel: undefined }],
      [4, { backup: true, backupLevel: 4 }],
    ] as const) {
      assert.deepEqual(await first.api('POST', PLACE, { place }), { ok: true, message: 'Saved' });
      assert.deepEqual([first.kept(), await first.shown()], [kept, place], `place ${place}`);
    }
    const [listed] = await first.api('GET', '/api/indexers');
    assert.deepEqual([listed.backup, listed.backupLevel], [true, 4]);
    const { undo } = await first.api('POST', '/api/indexers/Mine/remove');
    await first.api('POST', '/api/indexers/restore', { undo });
    assert.deepEqual([first.kept(), await first.shown()], [{ backup: true, backupLevel: 4 }, 4]);
    copy = first.saved();
  } finally { await first.stop(); }

  const restored = await start(t.signal, copy);
  try {
    assert.deepEqual([restored.kept(), await restored.shown()], [{ backup: true, backupLevel: 4 }, 4]);
  } finally { await restored.stop(); }
});

test('a backup from before there was an order is Backup 1; a place that is none is refused, and nothing is saved', { timeout: 60_000 }, async (t) => {
  const server = await start(t.signal, settings({ backup: true }));
  try {
    assert.equal(await server.shown(), 1);
    for (const sent of [{}, { place: -1 }, { place: 1.5 }, { place: '2' }, { place: null }, { place: 1e300 }, { on: true }]) {
      const r = await server.call('POST', PLACE, sent);
      assert.deepEqual([r.status, r.said], [400, { ok: false, message: 'Choose Main or one of the Backup numbers.' }], JSON.stringify(sent));
    }
    assert.equal((await server.call('POST', '/api/indexers/Nobody/backup', { place: 1 })).status, 404);
    assert.deepEqual(server.kept(), { backup: true, backupLevel: undefined });
  } finally { await server.stop(); }
});
