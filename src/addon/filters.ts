/**
 * Result Filters
 *
 * Filtering passes applied to search results:
 *  - applyRemakeFilter: content-dependent — drops results from the wrong
 *    version of a remade/rebooted show; deprioritizes yearless packs
 *  - applyQualityFilters: user-preference — drops hidden resolutions (and, fixed, 3D and disc images)
 */

import { parseQuality, parseVisualTag, visualTagFilterKey, parseYear } from '../parsers/metadataParsers.js';
import { isRemakeFiltered } from '../parsers/titleMatching.js';
import type { FilterConfig } from '../types.js';
import { named } from '../utils/appLog.js';

/**
 * Filter out results from the wrong version of a remade/rebooted show.
 * For season packs: correct year → kept; wrong year → removed; no year → deprioritized to end.
 * For episodes: yearless releases must contain the episode name; year-present releases must
 * match the expected year within ±1. Episode filtering is skipped when episodeName is unavailable.
 * Returns two arrays: results kept in their normal position, and packs deprioritized to the end.
 */
export function applyRemakeFilter(allResults: any[], hasRemake?: boolean, episodeName?: string, year?: string, titleYear?: string): { results: any[]; deprioritizedPacks: any[] } {
  if (!hasRemake || !year) return { results: allResults, deprioritizedPacks: [] };

  const yearMatchesAny = (parsed: string) => {
    const p = parseInt(parsed, 10);
    if (Math.abs(p - parseInt(year, 10)) <= 1) return true;
    if (titleYear && Math.abs(p - parseInt(titleYear, 10)) <= 1) return true;
    return false;
  };

  const removed: string[] = [];
  const deprioritizedTitles: string[] = [];
  const deprioritizedPacks: any[] = [];

  const results = allResults.filter(r => {
    if (r.isSeasonPack) {
      const parsedYear = parseYear(r.title);
      if (!parsedYear) {
        // Tagged so the sort keeps them at the bottom of the list.
        r._deprioritized = true;
        deprioritizedPacks.push(r);
        deprioritizedTitles.push(r.title);
        return false;
      }
      if (!yearMatchesAny(parsedYear)) {
        removed.push(r.title);
        return false;
      }
      return true;
    }
    // Regular episode — skip if episodeName unavailable (e.g. TVDB lookup failed)
    if (episodeName && isRemakeFiltered(r.title, episodeName, year, titleYear)) {
      removed.push(r.title);
      return false;
    }
    return true;
  });

  if (removed.length > 0) {
    console.log(`🎯 Remake filter: removed ${removed.length} result(s) from wrong version (${results.length} remaining)`);
    for (const title of removed) console.log(`   ✂️  "${named(title)}"`);
  }
  if (deprioritizedTitles.length > 0) {
    console.log(`🎯 Remake filter: deprioritized ${deprioritizedTitles.length} yearless season pack(s) to end of results`);
    for (const title of deprioritizedTitles) console.log(`   ⬇️  "${named(title)}"`);
  }

  return { results, deprioritizedPacks };
}

/**
 * A disc image by its name: a full Blu-ray (COMPLETE BLURAY, BDMV, BD25/50/66/100) or an ISO or IMG image. The Backend
 * can't play one, so it is never listed.
 */
const DISC_IMAGE = /\bCOMPLETE[. _-](UHD[. _-])?BLU-?RAY\b|\bBDMV\b|\bBD(25|50|66|100)\b|\b(UHD|BD)[. _-]?ISO\b|(^|[. _-])(ISO|IMG)([. _-]|$)/i;

export const isDiscImageRelease = (title: string): boolean => DISC_IMAGE.test(title);

/**
 * The old setting "which resolutions to show", for a Biome without answers: drop a release whose resolution is hidden.
 * 3D releases (today's default) and disc images are always dropped, with no setting.
 */
export function applyQualityFilters(allResults: any[], filterConfig?: FilterConfig): any[] {
  const hidden = filterConfig?.enabledPriorities?.resolution ?? {};
  const before = allResults.length;
  const results = allResults.filter(r => hidden[parseQuality(r.title)] !== false && visualTagFilterKey(parseVisualTag(r.title)) !== '3D'
    && !isDiscImageRelease(r.title));
  if (results.length < before) console.log(`🎯 Filtered ${before - results.length} by hidden resolutions, 3D and disc images (${results.length} remaining)`);
  return results;
}
