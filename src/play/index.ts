/**
 * Play module: stream handling, caches and the Play entry.
 * Re-exports the public symbols of the stream handler, caches and the Play entry.
 */

// Types
export type { RegenerationCandidate } from './types.js';

// Regeneration groups
export { createRegenerationGroup, addToRegenerationGroup, getRegenerationGroup, clearRegenerationGroups, regenerationGroupCount } from './regeneration.js';

// The Sources the lists' links name
export { linkRefsOf } from './streamLinks.js';

// Source memory (ready and dead Sources)
export { remember, recall } from './sourceMemory.js';

// Stream cache
export { getOrCreateStream, isStreamCached, evictReadyByVideoPath, clearTimeoutEntries } from './streamCache.js';

// Cache utilities
export { getCacheStats, clearStreamCache, clearReadyCache, forgetDeadSources, deleteCacheEntry, getCacheEntries, saveCacheToDisk } from './cacheUtils.js';

// The Play entry: its sessions and the adapter that runs its Walk
export { headStart, listAsked, playEntryFromCandidates, cancelAllPlayEntryWalks, getSessionPromise, hasAnySessions, clearResolvedSessions } from './playEntry.js';

// The backups asked when every sure Source fails
export { offerBackups, backupsOf, clearBackupAsks } from './backupAsk.js';

// Shared utilities
export { isPlayEntryActive } from './utils.js';

// Stream handler (Express endpoint)
export { handleStream } from './streamHandler.js';
