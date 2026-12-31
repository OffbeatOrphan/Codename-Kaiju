/**
 * The lists' searches under way, and who waits for each: the Device profiles whose player asked for that list and has
 * not opened another one since. When one opens a newer list it waits for its older ones no longer, as with an Ambush
 * (listAsked), except one a press waits on. A search nobody waits for any more is stopped: it drops what still waits in an
 * indexer's line (ListSearch).
 */
import { pressWaitsOn } from '../play/playEntry.js';
import { sessionOfProfile } from '../play/playContext.js';

interface UnderWay { cacheKey: string; stop: AbortController; waiting: Set<string> }
const underWay = new Set<UnderWay>();

/** A list's search begins, for this session (sessionKeyOf). `over` when its whole answer is in. */
export function listSearchBegins(cacheKey: string, sessionKey: string): { stop: AbortSignal; over: () => void } {
  const mine: UnderWay = { cacheKey, stop: new AbortController(), waiting: new Set([sessionKey]) };
  underWay.add(mine);
  return { stop: mine.stop.signal, over: () => { underWay.delete(mine); } };
}

/** The same list for another session, from what is saved so far: it waits for the rest too. */
export function joinListSearch(cacheKey: string, sessionKey: string): void {
  for (const search of underWay) if (search.cacheKey === cacheKey) search.waiting.add(sessionKey);
}

/** This Device profile's player asks for the list of `sessionKey`: it waits for no other one any more. */
export function newerListAsked(manifestKey: string, sessionKey: string): void {
  for (const search of underWay) {
    for (const key of search.waiting) {
      if (key !== sessionKey && sessionOfProfile(key, manifestKey) && !pressWaitsOn(key)) search.waiting.delete(key);
    }
    if (search.waiting.size === 0) {
      underWay.delete(search);
      search.stop.abort(new Error('nobody waits for this list any more'));
    }
  }
}
