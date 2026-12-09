/**
 * The backups asked when every sure Source fails.
 * A title whose backup indexers Kaiju Search did not need keeps, per showing (its Pulse Hunt session key), the one ask
 * of them its list's search offers. Every hunt of the showing (the Head start's, a press of Pulse Hunt, a clicked
 * entry's) asks through it once no sure Source is left, and the first to ask asks for them all: one ask per showing,
 * whichever hunt reaches the point first. Kept as long as the list's search (the search cache's fixed time).
 */

import { SEARCH_CACHE_TTL_SECONDS } from '../config/fixedValues.js';
import type { RegenerationCandidate } from './types.js';

/** An offered ask: what it runs (the backups' Sources joined to the list's, as candidates), and its answer once asked. */
interface Offered { ask: () => Promise<RegenerationCandidate[]>; answer?: Promise<RegenerationCandidate[]>; at: number }

const offered = new Map<string, Offered>();

/** An offer older than the list's search (the search cache's fixed time) is gone. */
const expired = (o: Offered, now = Date.now()): boolean => now - o.at > SEARCH_CACHE_TTL_SECONDS * 1000;

/** The list's search found the backups not needed: their later ask for this showing (a new search's replaces it). */
export function offerBackups(sessionKey: string, ask: () => Promise<RegenerationCandidate[]>): void {
  const now = Date.now();
  for (const [key, o] of offered) if (expired(o, now)) offered.delete(key);
  offered.set(sessionKey, { ask, at: now });
}

/**
 * The showing's ask of the backups, when its search offered one: it asks them the first time it is called and answers
 * every call after with the same candidates (none when the ask failed). Undefined when the backups were asked by Kaiju
 * Search already, or no indexer is a backup, or every one is.
 */
export function backupsOf(sessionKey: string): (() => Promise<RegenerationCandidate[]>) | undefined {
  const o = offered.get(sessionKey);
  if (!o || expired(o)) return undefined;
  return () => (o.answer ??= o.ask().catch(err => {
    console.error('❌ The backup indexers\' later ask failed:', err);
    return [];
  }));
}

/** Forget every offered ask (the search cache was cleared). */
export function clearBackupAsks(): void {
  offered.clear();
}
