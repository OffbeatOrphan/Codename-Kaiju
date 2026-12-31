/**
 * The backups asked when every sure Source fails.
 * A title with backup indexers Kaiju Search did not need keeps, per showing (its Pulse Hunt session key), the ask of them
 * its list's search offers: one step of them after another, each when the one before did not do. Every hunt of the showing
 * (the Ambush's, a press of Pulse Hunt, a clicked entry's) asks through it once no sure Source is left, and the first to
 * ask asks for them all: each step once per showing, whichever hunt reaches the point first. Kept as long as the list's
 * search (the search cache's fixed time).
 */

import { SEARCH_CACHE_TTL_SECONDS } from '../config/fixedValues.js';
import { config } from '../config/index.js';
import type { RegenerationCandidate } from './types.js';

/** Asks the backups not asked yet: every indexer's Sources, theirs joined, as candidates, and the ask of those still left. */
export type AskOffered = () => Promise<{ candidates: RegenerationCandidate[]; next?: AskOffered }>;

interface Offered { ask: AskOffered; at: number }

const offered = new Map<string, Offered>();

/** An offer older than the list's search (the search cache's fixed time) is gone. */
const expired = (o: Offered, now = Date.now()): boolean => now - o.at > SEARCH_CACHE_TTL_SECONDS * 1000;

/** Asks the first time it is called and answers every call after with the same: no candidates when the ask failed. */
function once(ask: AskOffered): AskOffered {
  let answer: ReturnType<AskOffered> | undefined;
  // While the Survey is on every download is refused, which is no reason to ask the backups.
  return () => (config.survey ? Promise.resolve({ candidates: [] }) : answer ??= ask().then(({ candidates, next }) => ({ candidates, ...(next ? { next: once(next) } : {}) }), err => {
    console.error('❌ The backup indexers\' later ask failed:', err);
    return { candidates: [] };
  }));
}

/** The list's search found the backups not needed: their later ask for this showing (a new search's replaces it). */
export function offerBackups(sessionKey: string, ask: AskOffered): void {
  const now = Date.now();
  for (const [key, o] of offered) if (expired(o, now)) offered.delete(key);
  offered.set(sessionKey, { ask: once(ask), at: now });
}

/**
 * The showing's ask of the backups, when its search offered one: the same for each of its hunts. Undefined when every
 * backup was asked by Kaiju Search already, or there are none.
 */
export function backupsOf(sessionKey: string): AskOffered | undefined {
  const o = offered.get(sessionKey);
  return o && !expired(o) ? o.ask : undefined;
}

/** Forget every offered ask (the search cache was cleared). */
export function clearBackupAsks(): void {
  offered.clear();
}
