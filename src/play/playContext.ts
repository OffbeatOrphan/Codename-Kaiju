/**
 * The play context: what a play of a list is for (type, season, episode, aired date,
 * episodes in season, the Play entry's session). Made once when the list is built and stored on its Regeneration group; the Head
 * start, a press of the Play entry and a list-entry play all read it, so each looks for the same episode. It holds identity
 * only: how a Source is keyed for the play is the Source memory's (`sourceMemory.ts`).
 */

import { buildEpisodePattern, buildDateEpisodePattern } from './utils.js';
import type { FlowTitle } from '../parsers/searchFlow.js';

export interface PlayContext {
  /** The Play entry's session for this title: one per installation (manifest key), title and episode. Empty without an id. */
  sessionKey: string;
  /** The installation (manifest key) this play was asked through. Carried explicitly alongside `sessionKey` so titles
   *  without an IMDb id (empty `sessionKey`) and expired-group tiles stay bound to their own Biome. */
  manifestKey?: string;
  type: string;
  /** The title's IMDb id (an episode's show's), or what stands for it (`tvdb:<id>`, a film's `tmdb:<id>`): the name lookup at play knows the title asked for by it. Absent
   *  in a group saved by an older Version and in a tile's envelope: no lookup at play then. */
  imdbId?: string;
  season?: number;
  episode?: number;
  /** Aired date (YYYY-MM-DD), for a daily show whose files are named by date. */
  aired?: string;
  episodesInSeason?: number;
  /** The title as Search Flow judges a release against it: the Play-time check's extra proof reads it. Absent
   *  in a group saved before it and in a tile's envelope: no extra proof then. */
  flow?: FlowTitle;
  /** The show an episode is of, as Search memory keys it (its IMDb id, else `tvdb:<id>`). Absent for a film, and
   *  in a group saved by an older Version or a tile's envelope: a play then teaches Search memory nothing. */
  show?: string;
  /** The title's length on TMDB in seconds: a film's, or the episode's own. A Source clearly shorter goes last
   *  in the hunt (walk.ts). Absent when TMDB gives none, in a group saved by an older Version and in a tile's
   *  envelope: no length check then. */
  length?: number;
  /** The title's length in seconds as any service gives it, for the size limit of a Biome's answers when TMDB gives none
   *  (`length`). Absent when unknown, in a group saved by an older Version and in a tile's envelope: no limit then. */
  runtime?: number;
  /** The title's original language (ISO 639-1, e.g. 'en', 'fr', 'ja'), when known. Absent when unknown, in a
   *  group saved by an older Version, or in a tile's envelope. */
  originalLanguage?: string;
}

/**
 * The Play entry's session key. It includes the manifest key so two Stremio installations asking for the same title don't
 * share the Play entry's session state.
 */
export function sessionKeyOf(manifestKey: string, type: string, imdbId: string | undefined, season?: number, episode?: number): string {
  return imdbId ? `${manifestKey}:${type}:${imdbId}:${season ?? ''}:${episode ?? ''}` : '';
}

/** Whether a Play entry session is one of this Device profile's (asked through its manifest key). */
export function sessionOfProfile(sessionKey: string, manifestKey: string): boolean {
  return sessionKey.startsWith(`${manifestKey}:`);
}

/** The manifest key a Play entry session was asked through. */
export function manifestKeyOf(sessionKey: string): string {
  return sessionKey.split(':', 1)[0];
}

/** The manifest key a play belongs to: its explicit `manifestKey`, else the prefix of its `sessionKey`. */
export function playManifestKey(play: PlayContext | undefined): string {
  return play?.manifestKey || (play?.sessionKey ? manifestKeyOf(play.sessionKey) : '');
}

export function makePlayContext(title: {
  manifestKey: string;
  type: string;
  imdbId?: string;
  season?: number;
  episode?: number;
  aired?: string;
  episodesInSeason?: number;
  flow?: FlowTitle;
  show?: string;
  length?: number;
  runtime?: number;
  originalLanguage?: string;
}): PlayContext {
  const { manifestKey, type, imdbId, season, episode, aired, episodesInSeason, flow, show, length, runtime, originalLanguage } = title;
  return {
    sessionKey: sessionKeyOf(manifestKey, type, imdbId, season, episode),
    ...(manifestKey ? { manifestKey } : {}),
    type,
    ...(imdbId ? { imdbId } : {}),
    ...(season !== undefined ? { season } : {}),
    ...(episode !== undefined ? { episode } : {}),
    ...(aired ? { aired } : {}),
    ...(episodesInSeason !== undefined ? { episodesInSeason } : {}),
    ...(flow ? { flow } : {}),
    ...(show && type === 'series' ? { show } : {}),
    ...(length ? { length } : {}),
    ...(runtime ? { runtime } : {}),
    ...(originalLanguage ? { originalLanguage } : {}),
  };
}

/** What a list entry's tile envelope carries of its play context, so a play of it finds the episode once the
 *  Regeneration group is gone (expired, or not kept over a restart). `pack`: the entry is marked a season pack. Nothing
 *  without a season and an episode. */
export function episodeForTile(play: PlayContext, pack = false): { season?: number; episode?: number; seasonpack?: 1; epcount?: number; aired?: string } {
  if (play.season === undefined || play.episode === undefined) return {};
  return {
    season: play.season, episode: play.episode, ...(pack ? { seasonpack: 1 as const } : {}),
    ...(play.episodesInSeason ? { epcount: play.episodesInSeason } : {}),
    ...(play.aired ? { aired: play.aired } : {}),
  };
}

/** A list entry's play context read back from its tile envelope (episodeForTile), when its Regeneration group is gone.
 *  When `manifestKey` is given (the route's authenticated Biome), stamps it onto the context and drops any `sk` that
 *  belongs to a different profile. */
export function playContextOfTile(
  tile: { sk?: string; ty?: string; season?: number; episode?: number; epcount?: number; aired?: string },
  manifestKey?: string,
): PlayContext {
  const sessionKey = tile.sk && (!manifestKey || sessionOfProfile(tile.sk, manifestKey)) ? tile.sk : '';
  return {
    sessionKey,
    ...(manifestKey ? { manifestKey } : {}),
    type: tile.ty ?? '',
    ...(tile.season !== undefined ? { season: tile.season } : {}),
    ...(tile.episode !== undefined ? { episode: tile.episode } : {}),
    ...(tile.aired ? { aired: tile.aired } : {}),
    ...(tile.epcount !== undefined ? { episodesInSeason: tile.epcount } : {}),
  };
}

/**
 * The episode a play is for, as the patterns that find it: `episodePattern` (SxxExx) and `filePattern`, which also
 * finds a file named by the episode's aired date. Neither without a season and an episode.
 */
export function episodeOf(play: PlayContext | undefined): { episodePattern?: string; filePattern?: string } {
  if (play?.season === undefined || play.episode === undefined) return {};
  const episodePattern = buildEpisodePattern(play.season, play.episode);
  const datePattern = buildDateEpisodePattern(play.aired);
  return { episodePattern, filePattern: datePattern ? `(?:${episodePattern}|${datePattern})` : episodePattern };
}
