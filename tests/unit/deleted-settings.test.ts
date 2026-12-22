// Deleted settings: the one drop list (deletedSettingsMigration.ts). An old config that holds one still loads, and loses
// it. Settings deleted before 0.2.0, the first release, are not on it: 0.2.0 dropped them already and nothing reads them.
// The whole path (config on disk → startup migration → /api/config, and a save from an old page) is INT-BACKEND-SETTING-001.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dropDeletedSettings } from '../../src/config/deletedSettingsMigration.ts';

test('the legacy text-search switch is dropped from an old config; the rest stays', () => {
  const c: Record<string, unknown> = { useTextSearch: true, searchConfig: { tmdbApiKey: 'tmdb' } };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, { searchConfig: { tmdbApiKey: 'tmdb' } });
  assert.equal(dropDeletedSettings(c), false, 'a second startup finds nothing to drop');
});

test('a config without deleted settings is left as it is', () => {
  const c: Record<string, unknown> = { play: { whenToResolve: 'on-results' }, searchConfig: { tmdbApiKey: 'tmdb' } };
  assert.equal(dropDeletedSettings(c), false);
  assert.deepEqual(c, { play: { whenToResolve: 'on-results' }, searchConfig: { tmdbApiKey: 'tmdb' } });
  assert.equal(dropDeletedSettings({}), false);
});

// No page has set these since the old settings app; 0.7.0 deleted them.
test('the per-indexer opt-out of the walk is dropped; the Ambush choice stays', () => {
  const c: Record<string, unknown> = { play: { whenToResolve: 'on-tile-selection', healthCheckIndexers: { Ninja: false } } };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, { play: { whenToResolve: 'on-tile-selection' } });
});

test('the health checks\' connection cap is dropped; the providers and the TLS choice stay', () => {
  const provider = { id: 'p1', name: 'News', host: 'news.example', port: 563, useTLS: true, username: 'u', password: 'p', enabled: true, type: 'pool' };
  const c: Record<string, unknown> = { healthChecks: { providers: [provider], maxTotalConnections: 12, verifyTlsCertificates: false } };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, { healthChecks: { providers: [provider], verifyTlsCertificates: false } });
});

test('per-indexer timeout fields are dropped; pagination, maxPages and backup stay', () => {
  const c: Record<string, unknown> = {
    indexers: [
      { name: 'Ninja', url: 'https://ninja.example/api', apiKey: 'k', enabled: true, pagination: true, maxPages: 3, backup: true, timeoutEnabled: false, timeout: 45 },
    ],
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, {
    indexers: [
      { name: 'Ninja', url: 'https://ninja.example/api', apiKey: 'k', enabled: true, pagination: true, maxPages: 3, backup: true },
    ],
  });
});

// Each of these was deleted before 0.2.0, whose startup already dropped it: no list here names it again.
test('settings deleted before 0.2.0 are no longer this list\'s', () => {
  const before = {
    healthChecks: { enabled: true, inspectionMethod: 'smart', autoQueueMode: 'top', providers: [] },
    play: { desiredBackups: 1, userPickFallback: 'uf-lobby', whenToResolve: 'on-results' },
    searchConfig: { movieSearchMethod: 'text', urlDedup: false, tmdbApiKey: 'tmdb' },
    indexers: [{ name: 'Ninja', url: 'https://ninja.example', apiKey: 'k', enabled: true, zyclops: { enabled: true }, logo: '/x.ico' }],
    indexerPriority: ['Ninja'], playDeliveryMethod: 'pipe', addonEnabled: false, autoPlay: { enabled: false },
  };
  const c = structuredClone(before) as Record<string, unknown>;
  assert.equal(dropDeletedSettings(c), false);
  assert.deepEqual(c, before);
});
