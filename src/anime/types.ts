/**
 * Anime Database Types
 *
 * Type definitions for offline anime mapping databases used to resolve
 * Kitsu/MAL/AniList/AniDB IDs to IMDB/TMDB/TVDB IDs.
 */

// Supported anime ID prefixes from Stremio
export type AnimeIdPrefix = 'kitsu' | 'mal' | 'anilist' | 'anidb';

// Parsed anime ID from a Stremio request
export interface ParsedAnimeId {
  prefix: AnimeIdPrefix;
  id: string;
  season?: number;
  episode?: number;
}

// Result of resolving an anime ID through the offline databases
export interface ResolvedAnimeIds {
  imdbId?: string;
  /** A film's TMDB id (Fribb, Anitrakt's film entry, Anime-Lists `tmdbid`): a film search's. */
  tmdbId?: string;
  /** The show's TV TMDB id (Anime-Lists `tmdbtv`, Anitrakt's TV entry): the only TMDB id an episode is asked by. */
  tmdbTvId?: string;
  tvdbId?: string;
  title?: string;
  year?: string;
  season?: number;      // Mapped season (from flat episode → TVDB season-based)
  episode?: number;     // Mapped episode (adjusted by offset)
}

/**
 * Fribb's anime-list-full.json entry as published, in either layout: the old one (`imdb_id` a string, `thetvdb_id`,
 * `themoviedb_id` a film's id) or the one since 2026 (`imdb_id` a list, `tvdb_id`, `themoviedb_id` `{ tv }` or
 * `{ movie: [...] }`). `readFribbEntry` (animeDatabase.ts) reads both into a FribbEntry.
 */
export interface FribbRawEntry {
  anidb_id?: number;
  anilist_id?: number;
  imdb_id?: string | string[] | null;
  kitsu_id?: number;
  mal_id?: number;
  themoviedb_id?: number | { tv?: number | number[]; movie?: number | number[] } | null;
  thetvdb_id?: number;
  tvdb_id?: number;
  type?: string;
  season?: {
    tvdb?: number;
    tmdb?: number;
  };
}

/** A Fribb entry as Codename: Kaiju keeps it, whichever layout the list came in. */
export interface FribbEntry {
  anidb_id?: number;
  anilist_id?: number;
  kitsu_id?: number;
  mal_id?: number;
  type?: string;
  season?: {
    tvdb?: number;
    tmdb?: number;
  };
  /** Every IMDb id of the entry (Fribb gives a list now, one string before). */
  imdbIds: string[];
  tvdbId?: number;
  /** A film's TMDB id. */
  tmdbMovieId?: number;
  /** A show's TV TMDB id. */
  tmdbTvId?: number;
}

// Kitsu-IMDB mapping entry (from stremio-kitsu-anime)
export interface KitsuImdbEntry {
  kitsu_id: number;
  imdb_id: string;
  title?: string;
  fromSeason?: number;
  fromEpisode?: number;
  /** Each of its episodes' number in the season, in order, when they do not follow each other from `fromEpisode`. */
  imdbEpisodes?: number[];
  nonImdbEpisodes?: number[];
}

// An entry of the anime names list (anime-offline-database: Manami's, continued by cedya77)
export interface ManamiEntry {
  sources: string[];
  title: string;
  type: string;
  episodes: number;
  status: string;
  animeSeason?: { season?: string; year?: number };
  synonyms?: string[];
}

// Anitrakt movie mapping entry
export interface AnitraktMovieEntry {
  myanimelist: { title: string; id: number };
  trakt: { title: string; id: number; slug: string; type: string };
  release_year: number;
  externals: { tmdb?: number; imdb?: string; letterboxd?: string };
}

// Anitrakt TV mapping entry
export interface AnitraktTvEntry {
  myanimelist: { title: string; id: number };
  trakt: { title: string; id: number; slug: string; type: string; season?: { id: number; number: number; externals?: { tvdb?: number; tmdb?: number; imdb?: string } }; is_split_cour?: boolean };
  release_year: number;
  externals: { tvdb?: number; tmdb?: number; imdb?: string; tvrage?: number };
}

// Anime Lists XML entry (parsed from XML)
export interface AnimeListEntry {
  anidbId: number;
  tvdbId?: number;
  defaultTvdbSeason?: number;
  episodeOffset?: number;
  tmdbTv?: number;
  tmdbSeason?: number;
  tmdbOffset?: number;
  tmdbId?: number;
  imdbId?: string;
  name?: string;
}

// Database status for health endpoint
export interface AnimeDatabaseStatus {
  loaded: boolean;
  lastRefresh?: string;     // ISO timestamp
  totalMappings: number;
  sources: {
    fribb: boolean;
    manami: boolean;
    kitsuImdb: boolean;
    anitraktMovies: boolean;
    anitraktTv: boolean;
    animeLists: boolean;
  };
  failures: string[];
}
