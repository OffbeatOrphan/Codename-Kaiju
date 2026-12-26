// What is picked in one question of a Biome's set-up, and the moves on it. The best level comes first; things on one
// level are equally good. Every move gives new levels back and never leaves an empty one.
export type Levels<T> = T[][];

/** Something that can be picked. */
export interface Choice<T extends string> {
  value: T;
  name: string;
  /** The line that explains it, on a tile. */
  about?: string;
}

const tidy = <T>(levels: Levels<T>) => levels.filter((level) => level.length > 0);
const without = <T>(levels: Levels<T>, pick: T) => levels.map((level) => level.filter((v) => v !== pick));

/** The level a pick is on, 0 the best; -1 when it isn't picked. */
export const levelOf = <T>(levels: Levels<T>, pick: T) => levels.findIndex((level) => level.includes(pick));

/** Picks a thing or takes it back. A new pick is equal to what is there until there is an order; then it goes below. */
export function tap<T>(levels: Levels<T>, pick: T, inOrder: boolean): Levels<T> {
  if (levelOf(levels, pick) >= 0) return tidy(without(levels, pick));
  return inOrder || levels.length !== 1 ? [...levels, [pick]] : [[...levels[0], pick]];
}

/** Gives a pick a level of its own, before the level that is now at `to` (`levels.length`: below them all). */
export function place<T>(levels: Levels<T>, pick: T, to: number): Levels<T> {
  const next = without(levels, pick);
  next.splice(to, 0, [pick]);
  return tidy(next);
}

/** One place up or down, never equal: past the neighbour, or out of a shared level to just above or just below it. */
export function step<T>(levels: Levels<T>, pick: T, way: 'up' | 'down'): Levels<T> {
  const at = levelOf(levels, pick);
  const shared = levels[at].length > 1;
  if (way === 'up') return place(levels, pick, shared ? at : Math.max(0, at - 1));
  return place(levels, pick, shared ? at + 1 : at + 2);
}

/** Whether up or down would change nothing: a pick alone at that end. */
export function atEnd<T>(levels: Levels<T>, pick: T, way: 'up' | 'down') {
  const end = levels[way === 'up' ? 0 : levels.length - 1];
  return end.length === 1 && end[0] === pick;
}

/** Makes a pick equal to the level above it. */
export function joinAbove<T>(levels: Levels<T>, pick: T): Levels<T> {
  const at = levelOf(levels, pick);
  if (at < 1) return levels;
  return tidy(without(levels, pick).map((level, i) => (i === at - 1 ? [...level, pick] : level)));
}

export const allEqual = <T>(levels: Levels<T>): Levels<T> => tidy([levels.flat()]);
export const allInOrder = <T>(levels: Levels<T>): Levels<T> => levels.flat().map((pick) => [pick]);
