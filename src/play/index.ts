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

// Stream cache & cache utilities
export { getOrCreateStream, isStreamCached, evictReadyByVideoPath, clearTimeoutEntries, getCacheStats, clearReadyCache, forgetDeadSources, getCacheEntries, saveCacheToDisk } from './streamCache.js';

// The Play entry: its sessions and the adapter that runs its Walk
export { headStart, listAsked, playEntryFromCandidates, cancelAllPlayEntryWalks, getSessionPromise, clearResolvedSessions } from './playEntry.js';

// The backups asked when every sure Source fails
export { offerBackups, backupsOf, clearBackupAsks } from './backupAsk.js';

// Shared utilities
export { isPlayEntryActive } from './utils.js';

// Stream handler (Express endpoint)
export { handleStream, clearProfileStreamState } from './streamHandler.js';
