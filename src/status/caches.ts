/**
 * The Status page's four caches: what is in each, and clearing one or all of them.
 *
 * - `video`: the Backend's own store of video; left out for a Backend that keeps none.
 * - `search`: the saved titles (what a title's list was made from) and the kept searches of the indexers.
 * - `nzb`: the NZB files downloaded from the indexers.
 * - `sources`: the Source memory, the healthy and the dead ones.
 *
 * One cleared alone takes nothing from the others: the video goes, and what the Backend prepared stays, as the healthy
 * Sources lead to it. All together begins with the video and the prepared files: when those could not be cleared, nothing
 * else is, and the error says why. Settings, Cooldowns and day counts are none of these caches.
 */

import { getActiveBackend } from '../backends/index.js';
import type { CacheClearScope } from '../backends/types.js';
import { clearNzbCache, nzbCacheStats } from '../health/nzbContentCache.js';
import { clearReadyCache, forgetDeadSources, rememberedCounts } from '../play/sourceMemory.js';

export interface CachesHeld {
  /** `bytes`: null when it could not be read. */
  video?: { bytes: number | null };
  search: { titles: number; searches: number };
  nzb: { files: number; bytes: number };
  sources: { healthy: number; dead: number };
}
export type CacheName = keyof CachesHeld;

/** The search cache: how much is in it, and clearing it (the add-on's). */
export interface SearchCache {
  count(): CachesHeld['search'];
  clear(): void;
}

export interface Caches {
  held(): Promise<CachesHeld>;
  /** Whether there is a cache of this name now. */
  has(name: unknown): name is CacheName;
  /** Clears one cache, or all; resolves with what went. */
  clear(name?: CacheName): Promise<Partial<CachesHeld>>;
}

async function clearVideo(scope: CacheClearScope): Promise<Pick<CachesHeld, 'video'>> {
  const backend = getActiveBackend();
  if (!backend.clearCache) return {};
  try {
    return { video: { bytes: (await backend.clearCache(scope)).freedBytes } };
  } catch (err) {
    throw new Error(`the ${backend.label} could not clear its cache: ${(err as Error).message}`);
  }
}

function clearSources(): CachesHeld['sources'] {
  const had = rememberedCounts();
  clearReadyCache();
  forgetDeadSources();
  return had;
}

export function cachesOf(search: SearchCache): Caches {
  const clearSearch = (): CachesHeld['search'] => {
    const had = search.count();
    search.clear();
    return had;
  };
  return {
    async held() {
      const backend = getActiveBackend();
      const bytes = backend.clearCache ? await (backend.cacheBytes?.() ?? Promise.resolve(null)).catch(() => null) : undefined;
      return {
        ...(bytes !== undefined ? { video: { bytes } } : {}),
        search: search.count(),
        nzb: nzbCacheStats(),
        sources: rememberedCounts(),
      };
    },
    has(name): name is CacheName {
      return name === 'search' || name === 'nzb' || name === 'sources' || (name === 'video' && getActiveBackend().clearCache !== undefined);
    },
    async clear(name) {
      switch (name) {
        case 'video': return clearVideo('cache');
        case 'search': return { search: clearSearch() };
        case 'nzb': return { nzb: await clearNzbCache() };
        case 'sources': return { sources: clearSources() };
        default: {
          const video = await clearVideo('all');
          const nzb = await clearNzbCache();
          return { ...video, search: clearSearch(), nzb, sources: clearSources() };
        }
      }
    },
  };
}
