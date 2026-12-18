// The Results settings: one set of three, kept in `filters` under their old names so an old config
// keeps them as they are:
//  - which resolutions to show: `enabledPriorities.resolution` (a resolution set to false is hidden)
//  - what to prefer, in order: `sortOrder`, the five keys below
//  - how many entries per resolution: `maxStreamsPerResolution` (absent: no limit)
// Everything else an old config or an old page's save holds goes: the movie and TV overrides, the regex rules and the
// SEL scoring (on an archive tag), the other filters, sorts and priority lists, and the
// remake, multi-episode, packs and editions switches (fixed at today's behaviour). Runs at startup and on every save.

/** What to prefer, by its key in `sortOrder`, in today's default order. */
export const PREFER_DEFAULT = ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'];

/** The words for each, as the Results page says them. */
const PREFER_WORDS: Record<string, string> = { quality: 'resolution', videoTag: 'source', size: 'size', visualTag: 'HDR', audioTag: 'audio' };

/** Every resolution a release can have, best first (the parser's names). */
export const RESOLUTIONS = ['4k', '1440p', '1080p', '720p', 'Unknown', '576p', '540p', '480p', '360p', '240p', '144p'];

export const MAX_PER_RESOLUTION = 50;

/** Codename: Kaiju's own Results settings: every resolution shown, today's prefer order, no limit per resolution. A
 *  config without saved ones gets them, and so does a new Device profile. */
export function defaultResultsSettings(): { sortOrder: string[]; enabledPriorities: { resolution: Record<string, boolean> } } {
  return { sortOrder: [...PREFER_DEFAULT], enabledPriorities: { resolution: {} } };
}

type Filters = Record<string, unknown> & {
  sortOrder?: unknown;
  enabledSorts?: Record<string, unknown>;
  enabledPriorities?: { resolution?: Record<string, unknown> };
  maxStreamsPerResolution?: unknown;
};

/** The three from an old or new `filters`, nothing else. */
function reduce(f: Filters): Record<string, unknown> {
  const old = Array.isArray(f.sortOrder) ? (f.sortOrder as unknown[]).filter((k): k is string => PREFER_DEFAULT.includes(k as string)) : [];
  const on = old.filter((k) => f.enabledSorts?.[k] !== false);
  // A sort an old page switched off goes after the ones that were on; one it never had goes last, in default order.
  const sortOrder = [...new Set([...on, ...old, ...PREFER_DEFAULT])];
  const hidden = Object.fromEntries(Object.entries(f.enabledPriorities?.resolution ?? {}).filter(([r, v]) => v === false && RESOLUTIONS.includes(r)));
  const out: Record<string, unknown> = { sortOrder, enabledPriorities: { resolution: hidden } };
  const n = f.maxStreamsPerResolution;
  // The old settings app's field had no top: a number above the page's 50 becomes 50, so the startup fold and a save agree;
  // anything below 1 or not a number means no limit.
  if (typeof n === 'number' && n >= 1) out.maxStreamsPerResolution = Math.min(Math.floor(n), MAX_PER_RESOLUTION);
  return out;
}

/** Reduce a config (or the sections a save sends) to the one set of three. True when anything changed. */
export function foldResultsSettings(c: Record<string, unknown>): boolean {
  let changed = false;
  for (const k of ['movieFilters', 'tvFilters']) if (k in c) { delete c[k]; changed = true; }
  const f = c.filters as Filters | undefined;
  if (f && typeof f === 'object') {
    const next = reduce(f);
    if (JSON.stringify(next) !== JSON.stringify(f)) { c.filters = next; changed = true; }
  }
  return changed;
}

/** One set of the three as a save sends it, kept as a save of the Results settings keeps it (`foldResultsSettings`:
 *  anything else dropped), or refused in words (`validateResultsSettings`). */
export function savedResultsSettings(sent: unknown): Record<string, unknown> {
  if (!sent || typeof sent !== 'object') throw new Error('The Results settings are missing.');
  const kept = reduce(sent as Filters);
  validateResultsSettings(kept as Filters);
  return kept;
}

/** Refuse, in words, Results settings the page could not have sent. */
export function validateResultsSettings(f: Filters): void {
  if (!f || typeof f !== 'object') throw new Error('The Results settings are missing.');
  const order = f.sortOrder;
  if (!Array.isArray(order) || order.length !== PREFER_DEFAULT.length || PREFER_DEFAULT.some((k) => !order.includes(k))) {
    const words = PREFER_DEFAULT.map((k) => PREFER_WORDS[k]);
    throw new Error(`What to prefer must list ${words.slice(0, -1).join(', ')} and ${words.at(-1)}, each once.`);
  }
  const res = f.enabledPriorities?.resolution ?? {};
  for (const [r, v] of Object.entries(res)) {
    if (!RESOLUTIONS.includes(r)) throw new Error(`Unknown resolution "${r}".`);
    if (typeof v !== 'boolean') throw new Error(`Resolution "${r}" must be shown or hidden.`);
  }
  if (RESOLUTIONS.every((r) => res[r] === false)) throw new Error('Show at least one resolution.');
  const n = f.maxStreamsPerResolution;
  if (n != null && !(Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_PER_RESOLUTION)) {
    throw new Error(`Entries per resolution must be a whole number from 1 to ${MAX_PER_RESOLUTION}, or no limit.`);
  }
}
