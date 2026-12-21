/**
 * The install keys that stopped being a profile's since Codename: Kaiju started: its link was replaced, or the profile
 * was deleted. What was asked through such a key before may still be under way (a list whose search is out), so whatever
 * would begin something new for it asks here first. A key that never was a profile's (Poke the Beast's, a test's
 * stand-in) is not one of them. A start has nothing under way, so this is kept in memory only.
 */
const ended = new Set<string>();

/** This key is no profile's any more (src/auth/auth.ts says so, once the change is written). */
export function linkEnds(manifestKey: string): void {
  ended.add(manifestKey);
}

export function linkEnded(manifestKey: string): boolean {
  return ended.has(manifestKey);
}
