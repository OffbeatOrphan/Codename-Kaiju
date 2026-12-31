/**
 * An anime episode's numbers: the episode counted straight through (fansubs' "One Piece - 1071"), and,
 * for a later cour or a season numbered on its own, the anime's own entry with the episode in it (AniDB's numbering:
 * "Spy x Family Part 2 - 02" for TVDB's S01E14), from the Anime-Lists offsets (already downloaded with the offline
 * anime lists). Kaiju Search asks an anime by both from its first search, and Search Flow takes a fit to either as
 * proof.
 */

import { getAnimeListsByTvdbId, getManamiByAnidbId } from './animeDatabase.js';

/** An anime's own entry for the requested episode: AniDB's anime (a cour or season of its own), its name (the anime names list's),
 *  and the episode in it; or, when the Anime-Lists give none, AniList's season entry (`from: 'anilist'`). */
export interface OwnNumbering { anidbId?: number; name: string; episode: number; from?: 'manami' | 'anilist' }

export interface AnimeNumbers {
  /** The episode counted straight through, when known. */
  absolute?: number;
  /** `absolute` was counted from the seasons before it, not TVDB's own number: asked, but no proof (`absoluteOf`). */
  counted?: true;
  /** The episode in its own entry, when that entry numbers it otherwise than `absolute`. */
  own?: OwnNumbering;
}

/** An episode's number counted straight through, and whether it was counted rather than TVDB's own (`absoluteOf`). */
export interface Absolute { number: number; counted: boolean }

/**
 * The episode counted straight through, the one place it is worked out (the ask from the start, the absolute
 * fallback, Search memory's way): TVDB's own absolute number, else a count, the episodes of the seasons before it
 * (TVDB's count, then Cinemeta's) plus the episode, a first season's episode itself when no count is known. A count
 * misses what TVDB files in season 0 (One Piece's 2013 special is absolute 590, so every One Piece episode after it
 * counts one short: S23E24 counts 1178, TVDB and fansubs say 1179), so a counted number is asked but is no proof that a
 * release is the episode. None for a special (season 0): it counts in no season.
 */
export function absoluteOf(n: { season?: number; episode?: number; absoluteEpisodeNumber?: number; tvdbPriorSeasonsCount?: number; priorSeasonsEpisodeCount?: number }): Absolute | undefined {
  if (!n.season || n.episode === undefined) return undefined;
  if (typeof n.absoluteEpisodeNumber === 'number') return { number: n.absoluteEpisodeNumber, counted: false };
  if (typeof n.tvdbPriorSeasonsCount === 'number') return { number: n.tvdbPriorSeasonsCount + n.episode, counted: true };
  if (typeof n.priorSeasonsEpisodeCount === 'number') return { number: n.priorSeasonsEpisodeCount + n.episode, counted: true };
  return n.season === 1 ? { number: n.episode, counted: true } : undefined;
}

/**
 * The anime's own entry for TVDB's season and episode, from the Anime-Lists offsets: the entry of that TVDB season
 * whose episode offset is the largest below the episode (a split cour's second half starts after its offset). Undefined
 * when the show has no entry for the season, or the episode is the entry's own with no offset (its numbering is the
 * season's), or the anime names list has no name for it.
 */
export function ownNumbering(tvdbId: number, season: number, episode: number): OwnNumbering | undefined {
  const entry = entryOf(getAnimeListsByTvdbId(tvdbId), season, episode);
  if (!entry || offsetOf(entry) === 0) return undefined;
  const name = getManamiByAnidbId(entry.anidbId)?.title;
  if (!name) return undefined;
  return { anidbId: entry.anidbId, name, episode: episode - offsetOf(entry) };
}

/** An Anime-Lists entry's episode offset in its TVDB season (none: 0). */
const offsetOf = (e: { episodeOffset?: number }): number => e.episodeOffset ?? 0;

/** The entry of TVDB's `season` (a real season, not 0) that holds `episode`: the one whose offset is the largest below
 *  it (a split cour's second half starts after its offset). */
function entryOf<T extends { defaultTvdbSeason?: number; episodeOffset?: number }>(entries: T[], season: number, episode: number): T | undefined {
  return entries.filter(e => season > 0 && e.defaultTvdbSeason === season && offsetOf(e) < episode).sort((a, b) => offsetOf(b) - offsetOf(a))[0];
}

/** An anime episode's numbers: counted straight through (none for TVDB's specials, season 0), and its own entry's when
 *  it has one. */
export function animeNumbers(n: Parameters<typeof absoluteOf>[0] & { tvdbId?: number }): AnimeNumbers {
  const absolute = absoluteOf(n);
  const own = n.tvdbId && n.season !== undefined && n.episode !== undefined ? ownNumbering(n.tvdbId, n.season, n.episode) : undefined;
  return {
    ...(absolute ? { absolute: absolute.number, ...(absolute.counted ? { counted: true as const } : {}) } : {}),
    ...(own && own.episode !== absolute?.number ? { own } : {}),
  };
}

/** An anime's own entry for an episode, as AniList's season pick needs it: how many own entries (seasons and
 *  cours, TVDB's specials left out) come before it, and the episode in it. */
export interface SeasonEntry { before: number; episode: number }

/**
 * Which of the anime's own entries holds TVDB's season and episode, from the Anime-Lists offsets: the entries of every
 * season, in order (season, then offset), and the episode within its entry. A show numbered straight through on TVDB
 * (Anime-Lists' season "a") is one entry. A season the Anime-Lists do not hold is one entry.
 */
export function seasonEntry(tvdbId: number | undefined, season: number, episode: number): SeasonEntry {
  const all = tvdbId ? getAnimeListsByTvdbId(tvdbId) : [];
  if (all.some(e => e.defaultTvdbSeason !== undefined && Number.isNaN(e.defaultTvdbSeason))) return { before: 0, episode };
  const own = all.filter(e => (e.defaultTvdbSeason ?? 0) > 0)
    .sort((a, b) => a.defaultTvdbSeason! - b.defaultTvdbSeason! || offsetOf(a) - offsetOf(b));
  const entry = entryOf(own, season, episode);
  if (!entry) {
    // A season the lists do not hold yet: the entries before it, and one for each earlier season they do not hold.
    const earlier = own.filter(e => e.defaultTvdbSeason! < season);
    const seasons = new Set(earlier.map(e => e.defaultTvdbSeason)).size;
    return { before: earlier.length + Math.max(0, season - 1 - seasons), episode };
  }
  return { before: own.indexOf(entry), episode: episode - offsetOf(entry) };
}
