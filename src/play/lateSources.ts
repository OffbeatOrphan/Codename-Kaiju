/**
 * Late Sources: what a slower indexer's answer adds once the list went out without it. One way of taking them,
 * for the list's Regeneration group (regeneration.addToRegenerationGroup) and for the Play entry's Walk under way (play).
 */

import type { RegenerationCandidate } from './types.js';
import { mergeSaidLanguages } from '../utils/languageCodes.js';
import { oldestPostedAt } from '../utils/uploadDate.js';

/** Same Source of a list: its NZB link and release name (as the list's entries find their candidate). */
const candidateKey = (c: RegenerationCandidate): string => `${c.nzbUrl}\u0000${c.title}`;

/**
 * The late candidates `held` does not hold yet (same NZB link and release name), in their order. One it holds takes
 * the late one's fields but its Search Flow mark (`flow`, `flowWhy`, `proof`), so a late copy of a Release joins its
 * Sources (`sources`) and the list's entry keeps its place and mark.
 */
export function mergeLate(held: readonly RegenerationCandidate[], late: readonly RegenerationCandidate[]): RegenerationCandidate[] {
  const byKey = new Map(held.map(c => [candidateKey(c), c]));
  const fresh: RegenerationCandidate[] = [];
  for (const c of late) {
    const mine = byKey.get(candidateKey(c));
    if (!mine) { fresh.push(c); continue; }
    const { flow: _flow, flowWhy: _why, proof: _proof, postedAt: latePostedAt, ...fields } = c;
    const said = mergeSaidLanguages(mine, fields);
    const postedAt = oldestPostedAt(mine.postedAt, latePostedAt);
    Object.assign(mine, fields, said);
    if (postedAt !== undefined) mine.postedAt = postedAt;
  }
  return fresh;
}

/** Each candidate's place in the whole list; one it does not hold has none (it never counts as after another). */
export function placesOf(whole: readonly RegenerationCandidate[]): (c: RegenerationCandidate) => number {
  const places = new Map(whole.map((c, i) => [candidateKey(c), i]));
  return c => places.get(candidateKey(c)) ?? -1;
}

/** Move the entries of a map keyed by list place along by `count` from place `at` on (late Sources put in at `at`). */
export function shiftPlaces<V>(byPlace: Map<number, V>, at: number, count: number): void {
  const moved = [...byPlace].map(([index, v]): [number, V] => [index >= at ? index + count : index, v]);
  byPlace.clear();
  for (const [index, v] of moved) byPlace.set(index, v);
}
