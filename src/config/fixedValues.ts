/**
 * Fixed values: what the search cache and the Source memory once let the user set. The values are those
 * settings' defaults. There is no setting and no env override: the one action left is Clear cache.
 */

/** How long a stream list's search answer is kept (2.5 hours), and with it the list's Regeneration group. */
export const SEARCH_CACHE_TTL_SECONDS = 9000;

/** How long a stream list's link plays after its Source was last listed or played (90 days), and the most Sources kept for
 *  links, the longest unused dropped first. */
export const STREAM_LINK_TTL_SECONDS = 90 * 86_400;
export const STREAM_LINKS_MAX = 90_000;

/** How long a Source the walk found ready is remembered (3 days). */
export const READY_MEMORY_TTL_SECONDS = 259200;

/** The most the dead marks may hold, oldest dropped first; a dead mark never expires by time. */
export const DEAD_MEMORY_MAX_MB = 50;
