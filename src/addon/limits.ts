/**
 * Stream Count Limit
 *
 * The old setting "entries per resolution", for a Biome without answers: applied after sorting, so the
 * top-ranked entries of each resolution stay.
 */

import { parseQuality } from '../parsers/metadataParsers.js';
import type { FilterConfig } from '../types.js';

export function applyStreamLimits(allResults: any[], filterConfig?: FilterConfig): any[] {
  const cap = filterConfig?.maxStreamsPerResolution;
  if (cap == null) return allResults;
  const counts: Record<string, number> = {};
  const results = allResults.filter(r => {
    const resolution = parseQuality(r.title);
    counts[resolution] = (counts[resolution] || 0) + 1;
    return counts[resolution] <= cap;
  });
  console.log(`🎯 Limited to ${cap} per resolution (${results.length} remaining)`);
  return results;
}
