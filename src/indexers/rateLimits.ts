/**
 * An indexer's Rate limits: the seven numbers' names, which values they take, and how a saved entry's are read. The
 * server checks a save with it, and the Indexers page (ui/src/app/pages/indexers/RateLimits.tsx) what was typed, so
 * both refuse the same things in the same words.
 */
import { AMBUSH_GRABS } from '../config/fixedValues.js';
export { AMBUSH_GRABS };

/** One indexer's Rate limits. Each number is a whole one of 1 or more; absent: no limit. */
export interface RateLimits {
  burst?: number;           // requests it may get at once after a quiet while; needs perMinute
  perMinute?: number;       // alone, burst counts as 1
  maxConcurrent?: number;   // requests under way at a time
  cooldownMinutes?: number; // the Cooldown after a refusal that names no time
  searchesPerDay?: number;  // in any 24 hours, as the app counts them
  grabsPerDay?: number;     // the same for NZB downloads
  ambushGrabs?: number;     // downloads before a press, for a showing; absent: 3, 0: no limit
}

/** One of the numbers. */
export type RateLimit = keyof RateLimits;

/** Each number's name on the page, in the page's order. */
export const RATE_LIMIT_NAMES: Record<RateLimit, string> = {
  burst: 'Burst',
  perMinute: 'Requests per minute',
  maxConcurrent: 'Most at once',
  cooldownMinutes: 'Cooldown (minutes)',
  searchesPerDay: 'Searches per day',
  grabsPerDay: 'Downloads per day',
  ambushGrabs: 'Downloads before a press',
};
export const RATE_LIMITS = Object.keys(RATE_LIMIT_NAMES) as RateLimit[];

const least = (k: RateLimit) => (k === 'ambushGrabs' ? 0 : 1);

function refusal(k: RateLimit): string {
  if (k === 'ambushGrabs') return 'Type a whole number, or 0 for no limit.';
  // Blank is not "no limit" here: the wait then grows by itself.
  if (k === 'cooldownMinutes') return 'Type a whole number of 1 or more, or leave it blank.';
  return 'Type a whole number of 1 or more, or leave it blank for no limit.';
}

/** The limits given, and why each one that can't be used is refused. One left out (or null) is not set, and so is
 *  Downloads before a press at its default; a field that is no limit is passed over. */
export function checkRateLimits(given: Readonly<Record<string, unknown>>): { limits: RateLimits; wrong: Partial<Record<RateLimit, string>> } {
  const limits: RateLimits = {};
  const wrong: Partial<Record<RateLimit, string>> = {};
  for (const k of RATE_LIMITS) {
    const v = given[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < least(k)) wrong[k] = refusal(k);
    else if (k !== 'ambushGrabs' || v !== AMBUSH_GRABS) limits[k] = v;
  }
  if (limits.burst !== undefined && limits.perMinute === undefined && !wrong.perMinute) {
    delete limits.burst;
    wrong.burst = 'It needs Requests per minute too. Fill that in, or clear this.';
  }
  return { limits, wrong };
}

/** A saved entry's limits. The file can be written by hand: what can't be used counts as not set. */
export function rateLimitsOf(saved: unknown): RateLimits {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  const { limits } = checkRateLimits(saved as Record<string, unknown>);
  if (limits.perMinute === undefined) delete limits.burst;
  return limits;
}

/** The most requests any 60 seconds can hold, or null for no limit. */
export function maxInSixtySeconds({ burst, perMinute }: RateLimits): number | null {
  return perMinute === undefined ? null : (burst ?? 1) + perMinute;
}
