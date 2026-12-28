/**
 * A list's releases in the order of its Biome's answers (src/biome/order.ts), for whoever asks: the list's rule, the
 * hunts of a list (Pulse Hunt, a clicked entry's) and the Gemini. What is asked for, whose Biome it is and the title's
 * facts come from the play context, so a hunt orders its candidates as their list did, but by the answers of now: what
 * the person has since said never to play is in no hunt. A Biome without answers has no order here: its list keeps the
 * three old settings' order and its hunts the list's.
 */

import { resultsSettingsFor } from '../config/deviceProfiles.js';
import { inOrder, type ListedRelease, type TitleToOrder } from '../biome/order.js';
import { factsOf } from '../biome/releaseFacts.js';
import type { BiomePicks } from '../biome/picks.js';
import { parseSeasonPack } from '../parsers/metadataParsers.js';
import { playManifestKey, type PlayContext } from './playContext.js';
import type { RegenerationCandidate } from './types.js';

/** A Biome's answers, and what its order has to know of the title. */
export interface HuntedBiome { picks: BiomePicks; title: TitleToOrder }

/** What the order reads of a release: a list's candidate has it all. */
export type OrderedRelease = Pick<RegenerationCandidate, 'title' | 'size' | 'episodeSize' | 'isSeasonPack' | 'listedLast' | 'postedAt' | 'indexerLanguages' | 'indexerSubtitles'>;

/** One film's or one episode's size: a season pack's, or a file of several episodes', per episode. A pack whose episodes
 *  nobody counted (an ID search's find) has none. */
export const sizeOf = (r: OrderedRelease): number | undefined =>
  (r.isSeasonPack || parseSeasonPack(r.title) ? r.episodeSize : r.episodeSize ?? r.size) || undefined;

export const listedRelease = (r: OrderedRelease): ListedRelease => ({
  name: r.title,
  size: sizeOf(r) ?? 0,
  ...(r.postedAt !== undefined ? { postedAt: r.postedAt } : {}),
  facts: factsOf(r),
});

/** What the order has to know of a play's title. Its length on TMDB, or else what another service gives. */
export function titleToOrder(play: PlayContext): TitleToOrder {
  const seconds = play.length ?? play.runtime;
  return {
    ...(play.originalLanguage ? { originalLanguage: play.originalLanguage } : {}),
    ...(seconds ? { minutes: seconds / 60 } : {}),
  };
}

/** The answers of the Biome a play was asked through, as they are now; undefined when its questions are not answered. */
export function biomeOf(play: PlayContext): HuntedBiome | undefined {
  const { picks } = resultsSettingsFor(playManifestKey(play));
  return picks && { picks, title: titleToOrder(play) };
}

/** Releases in a Biome's order, without what never plays; a remade show's packs with no year (`listedLast`) after the rest. */
export function inBiomeOrder<T>(releases: readonly T[], read: (release: T) => OrderedRelease, { picks, title }: HuntedBiome): T[] {
  const now = title.now ?? Date.now();
  const all = releases.map((release) => { const r = read(release); return { ...listedRelease(r), release, last: r.listedLast === true }; });
  const ordered = inOrder(all, picks, { ...title, now });
  return [...ordered.filter((r) => !r.last), ...ordered.filter((r) => r.last)].map((r) => r.release);
}

/** A list's candidates as a hunt of it takes them: in the order of its Biome's answers, or as the list has them. */
export function inHuntOrder(play: PlayContext, candidates: RegenerationCandidate[]): RegenerationCandidate[] {
  const biome = biomeOf(play);
  return biome ? inBiomeOrder(candidates, (c) => c, biome) : candidates;
}
