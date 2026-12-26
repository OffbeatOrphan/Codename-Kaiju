// The three old settings a Biome goes by until its questions are answered (the Results settings up to Version 0.9.1),
// kept in `filters` under their old names so an old config keeps them as they are. No page or call changes them:
//  - which resolutions to show: `enabledPriorities.resolution` (a resolution set to false is hidden)
//  - what to prefer, in order: `sortOrder`, the five keys below
//  - how many entries per resolution: `maxStreamsPerResolution` (absent: no limit)
// Everything else an old config holds goes: the movie and TV overrides, the regex rules and the
// SEL scoring (on an archive tag), the other filters, sorts and priority lists, and the
// remake, multi-episode, packs and editions switches (fixed at today's behaviour). Runs at startup.
// A Biome's answers (`picks`, src/biome/picks.ts) are kept beside the three; startup leaves them as they are.

import type { BiomePicks } from '../biome/picks.js';
import type { FilterConfig } from '../types.js';

/** What to prefer, by its key in `sortOrder`, in today's default order. */
export const PREFER_DEFAULT = ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'];

/** Every resolution a release can have, best first (the parser's names). */
export const RESOLUTIONS = ['4k', '1440p', '1080p', '720p', 'Unknown', '576p', '540p', '480p', '360p', '240p', '144p'];

const MAX_PER_RESOLUTION = 50;

/** Codename: Kaiju's own three: every resolution shown, today's prefer order, no limit per resolution. A
 *  config without saved ones gets them, and so does a new Device profile. */
export function defaultResultsSettings(): { sortOrder: string[]; enabledPriorities: { resolution: Record<string, boolean> } } {
  return { sortOrder: [...PREFER_DEFAULT], enabledPriorities: { resolution: {} } };
}

/** The three without the answers saved beside them. */
export function withoutPicks({ picks: _, ...three }: FilterConfig): FilterConfig {
  return three;
}

/** The three as given, with these answers beside them (none: not set up). */
export function withPicks(filters: FilterConfig, picks: BiomePicks | undefined): FilterConfig {
  return { ...withoutPicks(filters), ...(picks === undefined ? {} : { picks }) };
}

type Filters = Record<string, unknown> & {
  sortOrder?: unknown;
  enabledSorts?: Record<string, unknown>;
  enabledPriorities?: { resolution?: Record<string, unknown> };
  maxStreamsPerResolution?: unknown;
};

/** The three from an old `filters`, nothing else. */
function reduce(f: Filters): Record<string, unknown> {
  const old = Array.isArray(f.sortOrder) ? (f.sortOrder as unknown[]).filter((k): k is string => PREFER_DEFAULT.includes(k as string)) : [];
  const on = old.filter((k) => f.enabledSorts?.[k] !== false);
  // A sort an old page switched off goes after the ones that were on; one it never had goes last, in default order.
  const sortOrder = [...new Set([...on, ...old, ...PREFER_DEFAULT])];
  const hidden = Object.fromEntries(Object.entries(f.enabledPriorities?.resolution ?? {}).filter(([r, v]) => v === false && RESOLUTIONS.includes(r)));
  const out: Record<string, unknown> = { sortOrder, enabledPriorities: { resolution: hidden } };
  const n = f.maxStreamsPerResolution;
  // The old settings app's field had no top: a number above 50 becomes 50;
  // anything below 1 or not a number means no limit.
  if (typeof n === 'number' && n >= 1) out.maxStreamsPerResolution = Math.min(Math.floor(n), MAX_PER_RESOLUTION);
  return out;
}

/** Reduce a config to the one set of three, and the answers beside them. True when
 *  anything changed. */
export function foldResultsSettings(c: Record<string, unknown>): boolean {
  let changed = false;
  for (const k of ['movieFilters', 'tvFilters']) if (k in c) { delete c[k]; changed = true; }
  const f = c.filters as Filters | undefined;
  if (f && typeof f === 'object') {
    const next = withPicks(reduce(f) as unknown as FilterConfig, f.picks as BiomePicks | undefined);
    if (JSON.stringify(next) !== JSON.stringify(f)) { c.filters = next; changed = true; }
  }
  return changed;
}
