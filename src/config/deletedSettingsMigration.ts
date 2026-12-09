// The one drop list of deleted settings, kept apart from migrations.ts so it
// can be tested without loading a config from disk. Startup drops them from an old
// config; a save drops them from what a page loaded before the deletion still sends.

/** Settings deleted from each section, and why. */
const DELETED: Record<string, string[]> = {
  // The list-time Smart and Fixed checks: the health check runs only at play time. The on/off switch,
  // the mode, its batch and budget, the list's own sample count and archive switch, hiding blocked results,
  // the worker count and the per-indexer choice. The providers, the connection cap and TLS stay.
  // Auto-queue (replaced by the Head start).
  healthChecks: ['enabled', 'mode', 'archiveInspection', 'sampleCount', 'nzbsToInspect', 'inspectionMethod',
    'smartBatchSize', 'smartAdditionalRuns', 'smartMinHealthy', 'hideBlocked', 'maxConnections', 'healthCheckIndexers',
    'autoQueueMode'],
  // Backups: only the Source being played is prepared, the next only when it fails. The list entry's attempts
  // cap: a failed list entry walks on through the whole list, as the cap's default did.
  play: ['desiredBackups', 'backupProcessingLimit', 'maxAttempts',
    // The old Regeneration settings: the main switch (the Play entry is always on), "when a clicked entry
    // fails" (walking on is the only way), the preference mode and both sets of wait times (env only), the Sources
    // checked at once (env only), the articles to sample (fixed at 3) and the archive switch.
    'enabled', 'userPickFallback', 'preferenceMode', 'candidateCount', 'sampleCount', 'archiveInspection',
    'priorityMoviesTimeoutSeconds', 'priorityTvTimeoutSeconds', 'prioritySeasonPackTimeoutSeconds',
    'speedMoviesTimeoutSeconds', 'speedTvTimeoutSeconds', 'speedSeasonPackTimeoutSeconds'],
  // The old global search methods (Kaiju Search asks every indexer by ID and by name at once).
  // The priority dedup (an upload on several indexers is one Release).
  searchConfig: ['movieSearchMethod', 'tvSearchMethod', 'useTextSearchForAnime', 'indexerPriorityDedup',
    // The search switches, fixed at today's defaults (searchSwitches.ts), and the dead anime title switch.
    'includeSeasonPacks', 'seasonPackPagination', 'seasonPackAdditionalPages', 'skipAnimeTitleResolve', 'urlDedup', 'junkFilter',
    'cacheEmptyResults', 'absoluteEpisodeFallback', 'parallelAlternateTitleSearch', 'tvdbPreferEnglishTitle', 'aliasTitleFallback',
    'includeMultiSeasonPacks', 'seriesPackKeywords', 'seriesPackPagination', 'seriesPackAdditionalPages',
    // The remake and multi-episode switches of configs older than their move to the filters, fixed on.
    'enableRemakeFiltering', 'allowMultiEpisodeFiles'],
};

/** Settings deleted from every indexer entry, and why. */
const DELETED_PER_INDEXER: Record<'indexers', string[]> = {
  // The per-indexer search methods (Kaiju Search). Zyclops, deleted. The logo, which pointed at the old
  // app's favicon proxy.
  indexers: ['movieSearchMethod', 'tvSearchMethod', 'animeMovieSearchMethod', 'animeTvSearchMethod', 'zyclops', 'logo'],
};

/** Top-level settings deleted: the legacy text-search switch the search methods came from, the priority
 *  dedup's order of indexers, the legacy season-pack switch and Zyclops's address. */
const DELETED_TOP = ['useTextSearch', 'indexerPriority', 'includeSeasonPacks', 'zyclopsEndpoint',
  // Fixed values: one delivery (pipe, direct and both buffers deleted), one User-Agent, a fixed search cache and
  // Source memory. The play settings' older names go too, with the old proxy switch and the streaming mode.
  'playDeliveryMethod', 'playStreamBufferMB', 'playPipeBufferMB', 'playCacheTimeouts', 'userAgents',
  'cacheEnabled', 'cacheTTL', 'filterDeadNzbs', 'healthyNzbDbMode', 'healthyNzbDbTTL', 'healthyNzbDbMaxSizeMB',
  'deadNzbDbMode', 'deadNzbDbTTL', 'deadNzbDbMaxSizeMB',
  'streamingMode', 'nzbdavProxyEnabled', 'nzbdavStreamingMethod', 'nzbdavStreamBufferMB', 'nzbdavPipeBufferMB', 'nzbdavCacheTimeouts',
  // The AltMount prepare cap: env only (ALTMOUNT_PREPARE_TIMEOUT).
  'altmountPrepareTimeout',
  // The old Dashboard's "Addon" switch: its card is gone and nothing sets it again, so an old
  // false would empty every list for good. The addon is always on. Its card order went with the same Dashboard.
  'addonEnabled', 'cardOrder',
  // Auto-play: always on, a series' entries with the same binge tag.
  'autoPlay'];

/**
 * Top-level settings of the search services Codename: Kaiju no longer has (it searches only the user's own
 * indexers). The only place their names stay, so an old config that still holds them loads without them.
 */
const REMOVED_SERVICES = [
  // The index managers, removed: the choice of one, Prowlarr's and NZBHydra's settings, and the indexers synced
  // from either.
  'indexManager', 'prowlarrUrl', 'prowlarrApiKey', 'prowlarrTimeoutEnabled', 'prowlarrTimeout',
  'nzbhydraUrl', 'nzbhydraApiKey', 'nzbhydraUsername', 'nzbhydraPassword', 'nzbhydraTimeoutEnabled', 'nzbhydraTimeout',
  'syncedIndexers',
  // A search service, removed.
  'easynewsEnabled', 'easynewsUsername', 'easynewsPassword', 'easynewsPagination', 'easynewsMaxPages',
  'easynewsTimeoutEnabled', 'easynewsTimeout', 'easynewsMode', 'easynewsHealthCheck'];

/** Drop the removed services' settings from a loaded config; the names it dropped, in REMOVED_SERVICES's order. */
export function dropRemovedServices(c: Record<string, unknown>): string[] {
  const dropped = REMOVED_SERVICES.filter(k => k in c);
  for (const k of dropped) delete c[k];
  return dropped;
}

/** Env vars of the deleted settings: set, they are ignored (startup says so). */
export const DELETED_ENV = ['HEALTH_CHECK_ENABLED',
  // The search switches' and Zyclops's.
  'URL_DEDUP', 'JUNK_FILTER', 'CACHE_EMPTY_RESULTS', 'ABSOLUTE_EPISODE_FALLBACK', 'PARALLEL_ALTERNATE_TITLE_SEARCH',
  'TVDB_PREFER_ENGLISH_TITLE', 'ALIAS_TITLE_FALLBACK', 'ZYCLOPS_ENDPOINT',
  // Remake detection and multi-episode files, fixed on.
  'ENABLE_REMAKE_DETECTION', 'ALLOW_MULTI_EPISODE_FILES'];

/** Env vars of the settings now fixed (and their older names): set, they are ignored (startup says so). */
export const FIXED_ENV = ['PLAY_DELIVERY_METHOD', 'PLAY_STREAM_BUFFER_MB', 'STREAM_BUFFER_MB', 'PLAY_PIPE_BUFFER_MB',
  'CACHE_TTL', 'FILTER_DEAD_NZBS', 'INCLUDE_TIMEOUTS_AS_DEAD_NZBS',
  'STREAMING_MODE', 'NZBDAV_PROXY_ENABLED', 'NZBDAV_STREAMING_METHOD', 'NZBDAV_STREAM_BUFFER_MB', 'NZBDAV_PIPE_BUFFER_MB'];

/** Drop every deleted setting from a config (or from the sections a save sends). True when anything changed. */
export function dropDeletedSettings(c: Record<string, unknown>): boolean {
  let changed = false;
  for (const [section, keys] of Object.entries(DELETED)) {
    const s = c[section] as Record<string, unknown> | undefined;
    if (!s || typeof s !== 'object') continue;
    for (const k of keys) if (k in s) { delete s[k]; changed = true; }
  }
  for (const [list, keys] of Object.entries(DELETED_PER_INDEXER)) {
    const entries = c[list];
    if (!Array.isArray(entries)) continue;
    for (const e of entries as Record<string, unknown>[]) {
      if (!e || typeof e !== 'object') continue;
      for (const k of keys) if (k in e) { delete e[k]; changed = true; }
    }
  }
  for (const k of DELETED_TOP) if (k in c) { delete c[k]; changed = true; }
  return changed;
}
