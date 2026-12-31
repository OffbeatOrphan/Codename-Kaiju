/**
 * The day's counts: how many searches and NZB downloads each indexer got in the last 24 hours, as the app counts them. The
 * line (line.ts) counts a request as it gives it its turn, so one that is never sent counts for nothing; a test search
 * counts as a search, the capabilities not at all. They are counted without a limit too, so that one filled in later is
 * right from the start.
 *
 * At the user's own limit (Searches per day, Downloads per day) that kind rests (cooldown.ts) until enough of it is 24
 * hours old. A test search still goes then, and counts. A changed number holds at once (`followLimits`).
 *
 * Kept in indexer-state.json (state.ts), one number for each minute that had a request, so at most 1,441 for a kind however
 * high the limit is. A minute counts until all of it is 24 hours old: the wait can be up to a minute too long, never too short.
 */
import { configData } from '../config/schema.js';
import { cooldown, type OwnRest, type RestKind } from './cooldown.js';
import type { RequestKind } from './door.js';
import { rateLimitsOf } from './rateLimits.js';
import { statePart } from './state.js';

/** A minute since 1970, and how many requests it had. */
type Minute = [minute: number, requests: number];
/** The oldest minute first. */
type Days = Partial<Record<RestKind, Minute[]>>;

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
const KINDS: RestKind[] = ['search', 'grab'];
const COUNTED_AS: Partial<Record<RequestKind, RestKind>> = { search: 'search', test: 'search', grab: 'grab' };

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** The minutes that still count. One ahead of the clock, which was set back, is taken for the minute it is now: it would
 *  count for longer than a day otherwise. */
function counting(minutes: Minute[] = []): Minute[] {
  const now = Math.floor(Date.now() / MINUTE_MS);
  const still = minutes.filter(([minute]) => minute >= now - DAY_MINUTES && minute < now);
  const latest = minutes.reduce((sum, [minute, requests]) => (minute >= now ? sum + requests : sum), 0);
  return latest > 0 ? [...still, [now, latest]] : still;
}

function readMinutes(saved: unknown): Minute[] {
  if (!Array.isArray(saved)) return [];
  const minutes = saved.filter((m): m is Minute => Array.isArray(m) && m.length === 2 && m.every(isCount));
  return counting(minutes.sort(([a], [b]) => a - b));
}

const state = statePart<Days>('days', saved => {
  if (!saved || typeof saved !== 'object') return undefined;
  const { search, grab } = saved as Record<string, unknown>;
  return { search: readMinutes(search), grab: readMinutes(grab) };
});

const limitOf = (indexer: string, kind: RestKind): number | undefined =>
  rateLimitsOf(configData.indexers.find(i => i.name === indexer)?.rateLimits)[kind === 'grab' ? 'grabsPerDay' : 'searchesPerDay'];

function whyOf(kind: RestKind, limit: number): string {
  const what = kind === 'grab' ? (limit === 1 ? 'download' : 'downloads') : limit === 1 ? 'search' : 'searches';
  return `Your own limit of ${limit} ${what} per day is reached`;
}

/** The rest the user's own limit asks for now: until when and why; undefined while the day has room, or without a limit. */
function fullOf(indexer: string, kind: RestKind): OwnRest | undefined {
  const limit = limitOf(indexer, kind);
  if (limit === undefined) return undefined;
  const minutes = counting(state.get(indexer)?.[kind]);
  let left = minutes.reduce((sum, [, requests]) => sum + requests, 0);
  if (left < limit) return undefined;
  // More than one minute has to pass out of the day when the number was lowered below what was counted.
  const last = minutes.find(([, requests]) => (left -= requests) < limit)!;
  return { until: (last[0] + 1 + DAY_MINUTES) * MINUTE_MS, why: whyOf(kind, limit) };
}

export const dayCounts = {
  /** The request is sent now. */
  count(indexer: string, kind: RequestKind): void {
    const as = COUNTED_AS[kind];
    if (!as) return;
    const hadRoom = !fullOf(indexer, as);
    const now = Math.floor(Date.now() / MINUTE_MS);
    state.setSoon(indexer, { ...state.get(indexer), [as]: counting([...state.get(indexer)?.[as] ?? [], [now, 1]]) });
    const rest = fullOf(indexer, as);
    if (!rest) return;
    if (hadRoom) console.warn(`📅 ${indexer.replace(/\s+/g, ' ')}: ${rest.why[0].toLowerCase()}${rest.why.slice(1)}, no more for ${Math.ceil((rest.until - Date.now()) / MINUTE_MS)} minutes`);
    cooldown.rest(indexer, { kind: as, ...rest });
  },

  /** Why a request of this kind may not go, when the user's own limit for the day is reached. Never for a test search. */
  full(indexer: string, kind: RequestKind): string | undefined {
    return kind === 'search' || kind === 'grab' ? fullOf(indexer, kind)?.why : undefined;
  },

  /** The indexer's limits may have changed: the rest they ask for begins, changes or ends now. */
  followLimits(indexer: string): void {
    for (const kind of KINDS) {
      const rest = fullOf(indexer, kind);
      if (rest) cooldown.rest(indexer, { kind, ...rest });
      else cooldown.endRest(indexer, kind);
    }
  },
};

// The settings can have been changed while the app was not running.
for (const { name } of configData.indexers) dayCounts.followLimits(name);
