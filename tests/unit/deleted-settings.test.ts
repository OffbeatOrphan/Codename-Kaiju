// Deleted settings: the list-time Smart and Fixed checks, Auto-queue, backups and the
// list entry's attempts cap.
// An old config that holds them still loads, and loses them. The whole path (config on disk → startup migration →
// /api/config, and a save from an old page) is INT-BACKEND-SETTING-001.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dropDeletedSettings } from '../../src/config/deletedSettingsMigration.ts';
import { CAPS_VERSION, migrateLegacyCaps } from '../../src/config/capsMigration.ts';

const provider = { id: 'p1', name: 'News', host: 'news.example', port: 563, useTLS: true, username: 'u', password: 'p', enabled: true, type: 'pool' };

test('the deleted settings are dropped; providers, the connection cap, TLS and the Head start choice stay', () => {
  const c: Record<string, unknown> = {
    healthChecks: {
      enabled: true, mode: 'full', archiveInspection: false, sampleCount: 7, nzbsToInspect: 6,
      inspectionMethod: 'smart', smartBatchSize: 3, smartAdditionalRuns: 1, smartMinHealthy: 1,
      hideBlocked: true, maxConnections: 12, healthCheckIndexers: { Ninja: false },
      providers: [provider], maxTotalConnections: 8, verifyTlsCertificates: true, autoQueueMode: 'top',
    },
    play: { whenToResolve: 'on-results', desiredBackups: 1, backupProcessingLimit: 2, maxAttempts: 4 },
    // The old Dashboard's card order and its Addon switch, gone with the old settings app.
    cardOrder: ['health', 'play'], addonEnabled: false,
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, {
    healthChecks: { providers: [provider], maxTotalConnections: 8, verifyTlsCertificates: true },
    play: { whenToResolve: 'on-results' },
  });
});

test('a config without them is left as it is', () => {
  const c: Record<string, unknown> = { healthChecks: { providers: [provider] }, play: { whenToResolve: 'on-results' } };
  assert.equal(dropDeletedSettings(c), false);
  assert.deepEqual(c, { healthChecks: { providers: [provider] }, play: { whenToResolve: 'on-results' } });
  assert.equal(dropDeletedSettings({}), false);
});

// Kaiju Search: every indexer is asked by ID and by name at once, so the per-indexer movie and TV search
// method settings (and their anime twins, and the old global ones they came from) go from an old config.
test('the search method settings are dropped from every indexer and from the search settings; the rest stays', () => {
  const methods = { movieSearchMethod: ['text'], tvSearchMethod: ['imdb', 'text'], animeMovieSearchMethod: ['text'], animeTvSearchMethod: ['text'] };
  const caps = { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'tvdbid'] };
  const c: Record<string, unknown> = {
    useTextSearch: true,
    searchConfig: { movieSearchMethod: 'text', tvSearchMethod: 'imdb', useTextSearchForAnime: true, tmdbApiKey: 'tmdb' },
    indexers: [{ name: 'NinjaCentral', url: 'https://ninja.example', apiKey: 'k', enabled: true, caps, ...methods }],
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, {
    searchConfig: { tmdbApiKey: 'tmdb' },
    indexers: [{ name: 'NinjaCentral', url: 'https://ninja.example', apiKey: 'k', enabled: true, caps }],
  });
  assert.equal(dropDeletedSettings(c), false, 'a second startup finds nothing to drop');
});

// Caps saved by an older Version hold no version: the old parser stored unreadable caps as empty lists, so an
// empty list there means unknown (the indexer is asked by IMDb), not "no ID" as it does in caps read since (version 2).
test('a legacy config\'s empty caps lists become unknown at load; caps marked as read keep theirs', () => {
  const c: Record<string, unknown> = {
    indexers: [
      { name: 'Unread', caps: { movieSearchParams: [], tvSearchParams: [] } },
      { name: 'Half', caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: [] } },
      { name: 'Read', caps: { version: CAPS_VERSION, movieSearchParams: [], tvSearchParams: ['q', 'tvdbid'] } },
      { name: 'Never' },
    ],
  };
  assert.equal(migrateLegacyCaps(c), true);
  assert.deepEqual(c, {
    indexers: [
      { name: 'Unread', caps: { version: CAPS_VERSION } },
      { name: 'Half', caps: { version: CAPS_VERSION, movieSearchParams: ['q', 'imdbid'] } },
      { name: 'Read', caps: { version: CAPS_VERSION, movieSearchParams: [], tvSearchParams: ['q', 'tvdbid'] } },
      { name: 'Never' },
    ],
  });
  assert.equal(migrateLegacyCaps(c), false, 'a second startup finds nothing to change');
});

// Releases: an upload on several indexers is one Release, so the priority dedup (keep one indexer's copy of the
// same title and size) and its order of indexers are replaced and go from an old config.
test('the priority dedup and its indexer order are dropped; the other search settings stay', () => {
  const c: Record<string, unknown> = {
    indexerPriority: ['NinjaCentral', 'DrunkenSlug'],
    searchConfig: { indexerPriorityDedup: true, tmdbApiKey: 'tmdb' },
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, { searchConfig: { tmdbApiKey: 'tmdb' } });
});

// Search with nothing to set: the search switches are fixed at today's defaults (the dead anime title switch
// with them) and Zyclops is deleted, so an old config loses both; the TMDB and TVDB keys stay.
test('the search switches and every Zyclops setting are dropped; the TMDB and TVDB keys and the indexer stay', () => {
  const c: Record<string, unknown> = {
    includeSeasonPacks: false,
    zyclopsEndpoint: 'https://zyclops.example',
    searchConfig: {
      tmdbApiKey: 'tmdb', tvdbApiKey: 'tvdb', includeSeasonPacks: false, seasonPackPagination: false, seasonPackAdditionalPages: 3,
      skipAnimeTitleResolve: true, urlDedup: false, junkFilter: false, cacheEmptyResults: false, absoluteEpisodeFallback: false,
      parallelAlternateTitleSearch: true, tvdbPreferEnglishTitle: false, aliasTitleFallback: false, includeMultiSeasonPacks: false,
      seriesPackKeywords: ['Complete'], seriesPackPagination: false, seriesPackAdditionalPages: 2,
    },
    indexers: [{ name: 'NinjaCentral', url: 'https://ninja.example', apiKey: 'k', enabled: true,
      zyclops: { enabled: true, backbone: ['omicron'], providerHosts: 'news.example', showUnknown: true, singleIp: false, preZyclopsState: { enabled: true, proxy: true } } }],
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, {
    searchConfig: { tmdbApiKey: 'tmdb', tvdbApiKey: 'tvdb' },
    indexers: [{ name: 'NinjaCentral', url: 'https://ninja.example', apiKey: 'k', enabled: true }],
  });
  assert.equal(dropDeletedSettings(c), false, 'a second startup finds nothing to drop');
});

// Fixed values: one delivery, no buffers, one User-Agent, a fixed search cache and Source memory. Their settings
// go from an old config, under their play* names and the older nzbdav* names, and so does streamingMode.
test('the delivery, buffer, User-Agent, search cache and Source memory settings are dropped; the rest stays', () => {
  const c: Record<string, unknown> = {
    playDeliveryMethod: 'direct', playStreamBufferMB: 64, playPipeBufferMB: 4, playCacheTimeouts: false,
    streamingMode: 'nzbdav', nzbdavProxyEnabled: false, nzbdavStreamingMethod: 'pipe', nzbdavStreamBufferMB: 64, nzbdavPipeBufferMB: 4,
    nzbdavCacheTimeouts: false,
    userAgents: { indexerSearch: 'Custom/1.0', nzbDownload: 'Custom/1.0', webdavOperations: 'Custom/1.0', general: 'Custom/1.0' },
    cacheEnabled: false, cacheTTL: 60, filterDeadNzbs: false,
    healthyNzbDbMode: 'storage', healthyNzbDbTTL: 60, healthyNzbDbMaxSizeMB: 1, deadNzbDbMode: 'time', deadNzbDbTTL: 60, deadNzbDbMaxSizeMB: 1,
    altmountUrl: 'http://altmount.example',
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, { altmountUrl: 'http://altmount.example' });
});

// The old Regeneration settings: the Play entry, the Head start and walking on are just how Codename: Kaiju plays.
// Its main switch, "when a clicked entry fails", the preference mode and both sets of wait times, the sources checked
// at once, the articles to sample and the archive switch go, and so does the AltMount prepare cap (env only now).
// The Head start's own choice and the per-indexer opt-out stay.
test('the old Regeneration settings and the AltMount prepare cap are dropped; the Head start choice stays', () => {
  const c: Record<string, unknown> = {
    altmountUrl: 'http://altmount.example', altmountPrepareTimeout: 120,
    play: {
      enabled: false, whenToResolve: 'on-tile-selection', userPickFallback: 'uf-lobby', candidateCount: 5,
      preferenceMode: 'speed', archiveInspection: false, sampleCount: 7,
      priorityMoviesTimeoutSeconds: 60, priorityTvTimeoutSeconds: 20, prioritySeasonPackTimeoutSeconds: 45,
      speedMoviesTimeoutSeconds: 10, speedTvTimeoutSeconds: 5, speedSeasonPackTimeoutSeconds: 10,
      healthCheckIndexers: { Ninja: false },
    },
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, {
    altmountUrl: 'http://altmount.example',
    play: { whenToResolve: 'on-tile-selection', healthCheckIndexers: { Ninja: false } },
  });
  assert.equal(dropDeletedSettings(c), false, 'a second startup finds nothing to drop');
});

// The indexer logos: they pointed at the old settings app's favicon proxy, deleted with it; the settings app shows none.
test('the indexer logos are dropped from the indexers; the rest of each stays', () => {
  const c: Record<string, unknown> = {
    indexers: [{ name: 'Geek', url: 'https://api.nzbgeek.info/api', apiKey: 'k', enabled: true, logo: '/api/favicon?url=https://nzbgeek.info/favicon.ico' }],
  };
  assert.equal(dropDeletedSettings(c), true);
  assert.deepEqual(c, {
    indexers: [{ name: 'Geek', url: 'https://api.nzbgeek.info/api', apiKey: 'k', enabled: true }],
  });
});
