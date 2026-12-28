// "Closest first": what comes after a person's picks when nothing picked is there, worked out from the first pick.
// The order of a list and the words that tell it both go by this one table. The pages use it too, so it keeps to
// what picks.ts says about that.
import { screenPlaysColor, screenPlaysSharpness, type BiomeDraft, type BiomePicks, type Color, type Levels, type ReleaseFacts, type Source } from './picks.js';

/** The three things a person can hold on to, in the order they count when nothing else says so. */
export const HELD = ['sharpness', 'source', 'color'] as const;
export type Held = (typeof HELD)[number];

/** A sharpness a release can have, when its name says it. */
export type AnySharpness = Exclude<ReleaseFacts['sharpness'], 'Unknown'>;
export interface HeldValue {
  sharpness: AnySharpness;
  source: Source;
  color: Color;
}

/** From each first pick, that pick and then all others, the closest first. */
const CLOSEST: { [Q in Held]: Record<BiomePicks[Q][number][number], HeldValue[Q][]> } = {
  sharpness: {
    '4k': ['4k', '1440p', '1080p', '720p', 'lower'],
    '1080p': ['1080p', '1440p', '4k', '720p', 'lower'],
    '720p': ['720p', '1080p', 'lower', '1440p', '4k'],
  },
  source: {
    remux: ['remux', 'bluray', 'web'],
    bluray: ['bluray', 'remux', 'web'],
    web: ['web', 'bluray', 'remux'],
  },
  color: {
    dvHdr: ['dvHdr', 'hdr', 'sdr', 'dv'],
    dv: ['dv', 'dvHdr', 'hdr', 'sdr'],
    hdr: ['hdr', 'dvHdr', 'sdr', 'dv'],
    sdr: ['sdr', 'hdr', 'dvHdr', 'dv'],
  },
};

/** The picked levels, then everything not picked, one level each, closest to the first pick first. [] stays []: any.
 *  With `screen`, values the screen cannot play or show are left out. */
export function withClosest<Q extends Held>(
  question: Q,
  picks: BiomePicks[Q],
  screen?: Pick<BiomeDraft, 'screenSharpness' | 'screenColor'>,
): Levels<HeldValue[Q]> {
  const levels = picks as Levels<HeldValue[Q]>;
  if (!levels.length) return [];
  const allowed = (v: HeldValue[Q]): boolean => {
    if (question === 'sharpness') return screenPlaysSharpness(screen?.screenSharpness, v as AnySharpness);
    if (question === 'color') return screenPlaysColor(screen?.screenColor, v as Color);
    return true;
  };
  const first = levels.flat()[0];
  const kept = levels.map((level) => level.filter(allowed)).filter((level) => level.length);
  const picked = kept.flat();
  const table = CLOSEST[question] as Record<string, HeldValue[Q][]>;
  return [...kept, ...table[first].filter((v) => !picked.includes(v) && allowed(v)).map((v) => [v])];
}

/** How many steps the level at `at` is from the best one, for the copy closest to all of it: 1440p is half a step. */
export function stepsAway(levels: Levels<string>, at: number): number {
  const isHalf = (level: string[]) => level.length === 1 && level[0] === '1440p';
  const whole = levels.slice(0, at).filter((level) => !isHalf(level)).length;
  return isHalf(levels[at]) ? whole - 0.5 : whole;
}

/** What counts first, second and third. `best` and no answer yet leave them in their own order. */
export function heldOrder(holdOn: BiomePicks['holdOn'] | undefined): Held[] {
  const first = HELD.find((q) => q === holdOn) ?? 'sharpness';
  return [first, ...HELD.filter((q) => q !== first)];
}
