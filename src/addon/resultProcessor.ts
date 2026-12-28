/**
 * Result Processor — orchestration layer
 *
 * Ties together the two processing stages:
 *  - deduplicateAndPreFilter: content-only passes (cacheable) — remake filter
 *    (the same upload on several indexers is already one Release).
 *  - applyUserFilters: user-preference passes (re-run on every request) —
 *    URL dedup, then the order of a Biome's answers without what never plays (biomeHunt.ts), or while its questions are
 *    not answered: hidden resolutions, sort, the per-resolution limit.
 *
 * The actual implementations live in dedup.ts / filters.ts / sort.ts /
 * limits.ts. This file wires them together and re-exports the individual
 * passes for callers that want to invoke them directly.
 */

import { config } from '../config/index.js';
import type { FilterConfig } from '../types.js';
import { stripBareArchiveParts, deduplicateByUrl, deduplicateByIndexerContent } from './dedup.js';
import { applyRemakeFilter, applyQualityFilters, isDiscImageRelease } from './filters.js';
import { inBiomeOrder, listedRelease, type HuntedBiome, type OrderedRelease } from '../play/biomeHunt.js';
import { neverPlays } from '../biome/order.js';
import { sortResults } from './sort.js';
import { applyStreamLimits } from './limits.js';
import { named } from '../utils/appLog.js';
import { releasePostedAt } from '../utils/uploadDate.js';

/** A search's find as a Biome's order reads it. */
const orderedRelease = (r: any): OrderedRelease => {
  const postedAt = releasePostedAt(r);
  return {
    title: r.title, size: r.size, episodeSize: r.estimatedEpisodeSize, isSeasonPack: r.isSeasonPack, listedLast: r._deprioritized,
    ...(postedAt !== undefined ? { postedAt } : {}),
    indexerLanguages: r.indexerLanguages, indexerSubtitles: r.indexerSubtitles,
  };
};

/** How many of these the answers say never to play (a disc image never plays for anyone, so it is not one). */
export const neverPlayed = (results: any[], { picks, title }: HuntedBiome): number =>
  results.filter(r => !isDiscImageRelease(r.title) && neverPlays(listedRelease(orderedRelease(r)).facts, picks, title)).length;

// Re-export the individual passes so downstream callers can import from
// resultProcessor without caring about the submodule split.
export { stripBareArchiveParts, deduplicateByUrl, deduplicateByIndexerContent } from './dedup.js';
export { applyRemakeFilter, applyQualityFilters } from './filters.js';
export { sortResults } from './sort.js';
export { applyStreamLimits } from './limits.js';

/**
 * Content-dependent pre-processing: the remake filter.
 * These steps depend on the content, not user preferences — safe to cache.
 */
export function deduplicateAndPreFilter(allResults: any[], hasRemake?: boolean, episodeName?: string, year?: string, titleYear?: string): { results: any[]; deprioritizedPacks: any[] } {
  const { results, deprioritizedPacks } = applyRemakeFilter(allResults, hasRemake, episodeName, year, titleYear);
  return { results, deprioritizedPacks };
}

/**
 * User-preference-dependent processing: junk filter, dedup-by-url, then the asking Biome's answers alone, or while its
 * questions are not answered its three old settings (hidden resolutions, the prefer order, entries per resolution).
 * Runs on every request (including cache hits) to reflect current settings.
 * Deprioritized packs (yearless remake season packs) are filtered separately
 * and appended after sorting but before the limit.
 */
export function applyUserFilters(
  results: any[],
  deprioritizedPacks?: any[],
  options?: { quiet?: boolean; timings?: { sortMs: number }; filters?: FilterConfig; originalLanguage?: string; minutes?: number },
): any[] {
  // The sort's time, handed back so the list's step lines can show the filters and the sort apart.
  const sorted = (fn: () => any[]): any[] => {
    const t0 = performance.now();
    try { return fn(); } finally { if (options?.timings) options.timings.sortMs += performance.now() - t0; }
  };
  results = stripBareArchiveParts(results);
  results = deduplicateByIndexerContent(results);
  results = deduplicateByUrl(results);

  // The asking Device profile's answers and three old settings (`resultsSettingsFor`); the default's without one.
  const filterConfig = options?.filters ?? config.filters;
  const picks = filterConfig?.picks;
  if (picks) {
    const playable = [...results, ...(deprioritizedPacks ?? [])].filter(r => !isDiscImageRelease(r.title));
    const title = { originalLanguage: options?.originalLanguage, minutes: options?.minutes };
    results = sorted(() => inBiomeOrder(playable, orderedRelease, { picks, title }));
    if (results.length < playable.length && !options?.quiet) console.log(`🎯 Left out ${playable.length - results.length} the Biome's answers say never to play (${results.length} remaining)`);
  } else {
    results = applyQualityFilters(results, filterConfig);
    let filteredDeprioritized = deprioritizedPacks?.length ? applyQualityFilters(deprioritizedPacks, filterConfig) : [];
    if (filteredDeprioritized.length) {
      filteredDeprioritized = sorted(() => sortResults(filteredDeprioritized, filterConfig));
    }
    results = sorted(() => sortResults(results, filterConfig));
    results = [...results, ...filteredDeprioritized];
    results = applyStreamLimits(results, filterConfig);
  }
  // Printed only for the list's own pass (listRule.ts's logged `keeps`); its other asks are quiet.
  if (!options?.quiet) {
    console.log(`📊 Returning ${results.length} streams after filtering`);
    if (results.length > 0) {
      // Cap the dump so a 200-result search doesn't flood the log; truncated tail
      // still shows the count so it's clear the list is longer than what's printed.
      const FINAL_RESULTS_LOG_LIMIT = 30;
      const visible = results.slice(0, FINAL_RESULTS_LOG_LIMIT);
      console.log('');
      console.log('═══ Final Results ' + '═'.repeat(45));
      console.log(`📊 Final results (after filtering + sorting):`);
      visible.forEach((r, i) => {
        const tag = r.isSeasonPack ? '📦' : '🎬';
        const idx = (i + 1).toString().padStart(3, ' ');
        console.log(`   ${idx}. ${tag} ${named(r.title)} [${r.indexerName ?? 'unknown'}]`);
      });
      if (results.length > FINAL_RESULTS_LOG_LIMIT) {
        console.log(`   ... and ${results.length - FINAL_RESULTS_LOG_LIMIT} more`);
      }
    }
  }
  return results;
}
