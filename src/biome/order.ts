// The order of a Biome: what is known of the releases and a person's answers in, the list out, with what never plays
// left out. Pure, and the one home of that order: every list, Pulse Hunt and the choice of a backup ask here.
// A page may use it too, so it keeps to picks.ts's rule: nothing from outside src/biome/, no Node, ES2020.

import { HELD, heldOrder, stepsAway, withClosest, type Held } from './closest.js';
import { screenPlaysColor, screenPlaysSharpness, type BiomePicks, type ReleaseFacts } from './picks.js';

/** A release as the order sees it. */
export interface ListedRelease {
  /** Its name, only to settle a tie: between releases that are alike in every step, the order still has to be one. */
  name: string;
  /** In bytes, one film's or one episode's: a season pack's by its size per episode. 0 when nobody knows it. */
  size: number;
  /** When it was uploaded, in milliseconds since the Unix epoch. Missing or broken dates go in the oldest group. */
  postedAt?: number;
  facts: ReleaseFacts;
}

/** What the order has to know of the title that is asked for. */
export interface TitleToOrder {
  /** Its ISO code; missing when nobody knows it. */
  originalLanguage?: string;
  /** How long the film or the episode is; missing when nobody knows it, and then no size is over the limit. */
  minutes?: number;
  /** The time upload ages are measured against, in milliseconds since the Unix epoch. */
  now?: number;
}

/** A dub that doesn't say in what language, and a release in none of the wanted ones: after every level. */
const DUB_IN_WHAT = 80, NOT_WANTED = 90;

/** The languages that are a title's original: the lists of titles say "Spanish" for one from Latin America too. None when
 *  nobody knows it. */
const originalsOf = (original: string | undefined): string[] =>
  (original === undefined ? [] : original === 'es' ? ['es', 'es-419'] : [original]);

/** How far down the wanted languages a release is; 0 is the best. */
function languageStep(facts: ReleaseFacts, picks: BiomePicks, original: string | undefined): number {
  const dubbed = picks.foreign === 'dubbed';
  // With the original nobody knows, the person's own languages are all there is to go by.
  const originals = originalsOf(original);
  const own = originals.length ? [originals] : [];
  const wanted: string[][] = dubbed ? [...picks.languages, ...own]
    : [...own, ...picks.languages.map((level) => level.filter((l) => !originals.includes(l))).filter((level) => level.length)];
  if (!facts.languages.length) {
    if (facts.severalLanguages) return dubbed && !(original && wanted[0].includes(original)) ? 0.5 : 0;
    if (facts.dubbed) return DUB_IN_WHAT;
    if (original === undefined) return dubbed ? wanted.length : 0;
    return wanted.findIndex((level) => level.includes(original));
  }
  const at = wanted.findIndex((level) => level.some((l) => facts.languages.includes(l)));
  if (facts.severalLanguages && !dubbed) return 0;
  return at < 0 ? NOT_WANTED : at;
}

/** Whether the person said never to play this one: something the screen can't play, a last resort that is switched off,
 *  or a dub (a release without the original language, when that is wanted and dubs are off). */
export function neverPlays(facts: ReleaseFacts, picks: BiomePicks, title: TitleToOrder): boolean {
  if (!screenPlaysSharpness(picks.screenSharpness, facts.sharpness)) return true;
  if (!screenPlaysColor(picks.screenColor, facts.color)) return true;
  if (lastResortsOf(facts, picks).some((key) => !picks.lastResort[key])) return true;
  if (picks.foreign === 'dubbed' || picks.dubs) return false;
  // Without the original, a language in the name proves nothing: only a name that says "dubbed" does.
  if (title.originalLanguage === undefined) return facts.dubbed && !facts.severalLanguages;
  return languageStep(facts, picks, title.originalLanguage) > 0;
}

const lastResortsOf = (facts: ReleaseFacts, picks: BiomePicks) =>
  (Object.keys(picks.lastResort) as (keyof BiomePicks['lastResort'])[]).filter((key) => facts[key]);

/** The level a value is on; after all of them when it is on none. */
function levelOf(levels: readonly (readonly string[])[], value: string | undefined): number {
  const at = levels.findIndex((level) => value !== undefined && level.includes(value));
  return at < 0 ? levels.length : at;
}

/** The best first, for a question nobody answered. A sharpness the name does not say is likelier to be a fair one. */
const SHARPEST: ReleaseFacts['sharpness'][] = ['4k', '1440p', '1080p', '720p', 'Unknown', 'lower'];
const BEST_SOURCE = ['remux', 'bluray', 'web', 'other'];

const DAY_MS = 24 * 60 * 60 * 1000;
const ONE_YEAR_MS = 365 * DAY_MS;
const THREE_YEARS_MS = 1095 * DAY_MS;

/** A valid upload timestamp not after `now`; undefined when missing, non-finite, or in the future. */
function validPostedAt(postedAt: number | undefined, now: number | undefined): number | undefined {
  if (typeof now !== 'number' || !Number.isFinite(now)) return undefined;
  if (typeof postedAt !== 'number' || !Number.isFinite(postedAt)) return undefined;
  return postedAt <= now ? postedAt : undefined;
}

/** Upload age group: 0 under 365 days, 1 from 365 up to (not including) 1,095 days, 2 for 1,095+ days or no valid date. */
function ageGroup(postedAt: number | undefined, now: number | undefined): number {
  const valid = validPostedAt(postedAt, now);
  if (valid === undefined) return 2;
  const ageMs = now! - valid;
  if (ageMs < ONE_YEAR_MS) return 0;
  if (ageMs < THREE_YEARS_MS) return 1;
  return 2;
}

/** Newest valid upload first; any valid date beats a missing or broken one. */
function compareNewest(a: number | undefined, b: number | undefined, now: number | undefined): number {
  const va = validPostedAt(a, now);
  const vb = validPostedAt(b, now);
  if (va === vb) return 0;
  if (va === undefined) return 1;
  if (vb === undefined) return -1;
  return va > vb ? -1 : 1;
}

/** Sizes within 10% of each other count as the same. In fixed steps of 10%, so that two releases keep their order
 *  whatever else is in the list; two that are closer than that can still be on either side of a step. */
const sizeStep = (size: number): number => (size > 0 ? Math.round(Math.log(size) / Math.log(1.1)) : 0);

/** Where a release stands in each step of the order, the first step first; lower is better. Age and size are the last two. */
function stepsOf({ facts, size, postedAt }: ListedRelease, picks: BiomePicks, title: TitleToOrder): number[] {
  const { languages, holdOn, maxGbPerHour } = picks;
  const over = maxGbPerHour !== null && !!title.minutes && size / 1e9 / (title.minutes / 60) > maxGbPerHour;
  const held = heldOrder(holdOn).map((question) => {
    const levels: string[][] = withClosest(question, picks[question], picks), at = levelOf(levels, facts[question]);
    // On no level at all (television, a sharpness the name does not say): further than every one of them.
    return { at, steps: at < levels.length ? stepsAway(levels, at) : at };
  });
  const originals = originalsOf(title.originalLanguage);
  const foreign = !languages.flat().some((l) => originals.includes(l));
  const nothingPicked = ![...HELD, 'extras' as const].some((question) => picks[question].length);
  return [
    languageStep(facts, picks, title.originalLanguage),
    // Its colors come out wrong on a screen without Dolby Vision.
    Number(facts.color === 'dv' && !picks.color.flat().includes('dv')),
    lastResortsOf(facts, picks).length,
    Number(over),
    holdOn === 'best' ? held.reduce((sum, { steps }) => sum + steps, 0) : 0,
    ...held.map(({ at }) => at),
    facts.source === 'web' ? levelOf(picks.service, facts.service) : 0,
    ...picks.extras.map((level) => level.filter((extra) => !facts[extra]).length),
    foreign ? Math.min(...facts.subtitles.map((l) => levelOf(languages, l)), languages.length) : 0,
    picks.sharpness.length ? 0 : SHARPEST.indexOf(facts.sharpness),
    nothingPicked ? BEST_SOURCE.indexOf(facts.source) : 0,
    ageGroup(postedAt, title.now),
    over ? sizeStep(size) : -sizeStep(size),
  ];
}

/** The first step that tells two releases apart decides; 0 when none does. */
function compareSteps(a: number[], b: number[]): number {
  const i = a.findIndex((step, n) => step !== b[n]);
  return i < 0 ? 0 : a[i] - b[i];
}

/** The releases in the Biome's order, the best first, without those that never play. */
export function inOrder<T extends ListedRelease>(releases: T[], picks: BiomePicks, title: TitleToOrder): T[] {
  return releases.filter((r) => !neverPlays(r.facts, picks, title))
    .map((release) => ({ release, steps: stepsOf(release, picks, title) }))
    .sort((a, b) => compareSteps(a.steps, b.steps)
      || compareNewest(a.release.postedAt, b.release.postedAt, title.now)
      || (a.release.name < b.release.name ? -1 : a.release.name > b.release.name ? 1 : 0)
      || b.release.size - a.release.size)
    .map(({ release }) => release);
}

/** Whether `ready` may go before `above`, a release it is not listed before: it may play, and no step of the order puts it
 *  on a lower level. The age and the size are not looked at. */
export function noWorse(ready: ListedRelease, above: ListedRelease, picks: BiomePicks, title: TitleToOrder): boolean {
  const steps = (release: ListedRelease) => stepsOf(release, picks, title).slice(0, -2);
  return !neverPlays(ready.facts, picks, title) && compareSteps(steps(ready), steps(above)) <= 0;
}
