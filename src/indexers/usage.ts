/**
 * Each indexer's use of its daily limits (the Indexers page's "Used today"): the numbers the indexer itself
 * reports in its search replies (<newznab:apilimits>), from its latest reply. Codename: Kaiju doesn't count for the indexer:
 * only the indexer knows its limits and its own day. A report older than a day is not today's, and an indexer that
 * never reports has none. Kept in memory: after a restart the next search reports again.
 */
import type { ApiLimits } from '../parsers/newznabClient.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const reported = new Map<string, { limits: ApiLimits; at: number }>();

/** Keep what an indexer's search reply reported (nothing when it reported nothing). */
export function noteApiLimits(indexerName: string, limits: ApiLimits | undefined, now = Date.now()): void {
  if (limits) reported.set(indexerName, { limits, at: now });
}

/** What the indexer last reported, when it was within a day. */
export function usageOf(indexerName: string, now = Date.now()): ApiLimits | undefined {
  const r = reported.get(indexerName);
  return r && now - r.at < DAY_MS ? r.limits : undefined;
}

/** An indexer renamed or removed: its report goes with it. */
export function forgetUsage(indexerName: string): void {
  reported.delete(indexerName);
}
