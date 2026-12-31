/**
 * External ID Resolver
 *
 * Resolves IMDB IDs (from Stremio) to external service IDs (TMDB, TVDB)
 * for use with Newznab indexer search parameters.
 *
 * Caches resolved IDs for 24 hours since these mappings are essentially permanent.
 */

import axios from 'axios';
import NodeCache from 'node-cache';
import { config } from './config/index.js';
import { SEARCH_SWITCHES } from './config/searchSwitches.js';
import { tvdbLoginBody } from './lookups/keyTests.js';
import { timeTitleRequest } from './utils/stepTiming.js';
import { FAILED_LOOKUP_S, joinable, lookupFailed } from './utils/failedLookups.js';
import { aboutTitle, named } from './utils/appLog.js';
import { normalizeOriginalLanguage } from './utils/languageCodes.js';

// Cache resolved IDs for 24 hours
const KEEP_S = 86400;
const idCache = new NodeCache({ stdTTL: KEEP_S });

/** A failed request is no answer and never kept as one. This only leaves the same request alone for a minute, so a TVDB
 *  that is down is not asked, and waited for, by every lookup meanwhile. A list made in that minute hears of it too
 *  (`lookupFailed`), but for want of a token (`noToken`): there the login says whether it failed or the key is refused. */
const markFailed = (cacheKey: string, why: 'request' | 'noToken' = 'request'): void => {
  idCache.set(`failed:${cacheKey}`, why, FAILED_LOOKUP_S);
  if (why === 'request') lookupFailed();
};
const failedLately = (cacheKey: string): boolean => {
  const why = idCache.get<string>(`failed:${cacheKey}`);
  if (why === 'request') lookupFailed();
  return why !== undefined;
};

/** TVDB's facts whose English name could not be asked: good for now, kept no longer than the failure. */
export interface MaybeUnnamed { nameFailed?: true }
const keepSeconds = (facts: MaybeUnnamed): number => (facts.nameFailed ? FAILED_LOOKUP_S : KEEP_S);

/** A title's ID at another place, as a Newznab search takes it. */
export interface ExternalId { idParam: string; idValue: string }

/** A title's TMDB and TVDB IDs, as far as they are known. */
export interface TitleIds { tmdb?: ExternalId; tvdb?: ExternalId }

export const tmdbIdOf = (id: number | string): ExternalId => ({ idParam: 'tmdbid', idValue: String(id) });
export const tvdbIdOf = (id: number | string): ExternalId => ({ idParam: 'tvdbid', idValue: String(id) });

/** The id Codename: Kaiju gives a film TMDB knows no IMDb ID of, where another film's IMDb ID stands: `tmdb:<number>`. It
 *  goes to no place that takes IMDb IDs. */
export const tmdbFilmId = (tmdbId: number): string => `tmdb:${tmdbId}`;
/** The TMDB number in such an id (`tmdbFilmId`); undefined for any other. */
export function tmdbNumberOf(id: string): number | undefined {
  const number = /^tmdb:(\d+)$/.exec(id)?.[1];
  return number === undefined ? undefined : Number(number);
}

/** Keep the ID a place found the title under, as soon as it is known: a name or runtime that fails or comes late after it
 *  loses no ID. Kept twice as long as the names (24 h), so a name still known never stands without its ID. */
const keepId = (imdbId: string, place: keyof TitleIds, id: ExternalId): void => { idCache.set(`id:${imdbId}:${place}`, id, 2 * 86400); };

/** The IDs the lookups of a title got so far from TMDB and TVDB (the Title lookup's, or an earlier one's); asks nobody. */
export const knownIds = (imdbId: string): TitleIds => ({ tmdb: idCache.get<ExternalId>(`id:${imdbId}:tmdb`), tvdb: idCache.get<ExternalId>(`id:${imdbId}:tvdb`) });

/** A title's original title on TMDB and the language it is in (ISO 639-1, as TMDB gives it: `es`, `ko`). */
export interface TmdbOriginal { title: string; language?: string }

const originalOf = (title: unknown, language: unknown): TmdbOriginal | undefined =>
  typeof title === 'string' && title.trim() !== ''
    ? { title, ...(typeof language === 'string' && language ? { language } : {}) }
    : undefined;

/** TMDB genre ID for Animation. */
const TMDB_ANIMATION_GENRE_ID = 16;

const isAnimationGenres = (genreIds: unknown): boolean | undefined =>
  Array.isArray(genreIds) ? genreIds.includes(TMDB_ANIMATION_GENRE_ID) : undefined;

/**
 * Shared TMDB /find lookup — returns both the numeric ID and the canonical title.
 */
async function findOnTmdb(
  imdbId: string,
  type: 'movie' | 'series'
): Promise<{ id: number; title: string; year?: string; original?: TmdbOriginal; originalLanguage?: string; isAnimation?: boolean } | null> {
  const apiKey = config.searchConfig?.tmdbApiKey;
  if (!apiKey) {
    console.warn('⚠️  TMDB API key not configured');
    return null;
  }

  // Detect v4 Read Access Token (JWT format, long) vs v3 API key (short hex)
  const isReadAccessToken = apiKey.length > 40 || apiKey.startsWith('eyJ');

  const response = await timeTitleRequest('TMDB', 'title', () => axios.get(`https://api.themoviedb.org/3/find/${encodeURIComponent(imdbId)}`, {
    params: {
      external_source: 'imdb_id',
      ...(isReadAccessToken ? {} : { api_key: apiKey }),
    },
    headers: isReadAccessToken ? { Authorization: `Bearer ${apiKey}` } : {},
    timeout: 5000,
  }));

  const data = response.data;

  if (type === 'movie' && data.movie_results?.length > 0) {
    const movie = data.movie_results[0];
    keepId(imdbId, 'tmdb', tmdbIdOf(movie.id));
    const year = movie.release_date?.match(/^\d{4}/)?.[0];
    return {
      id: movie.id, title: movie.title, year,
      original: originalOf(movie.original_title, movie.original_language),
      originalLanguage: normalizeOriginalLanguage(movie.original_language),
      isAnimation: isAnimationGenres(movie.genre_ids),
    };
  } else if (type === 'series' && data.tv_results?.length > 0) {
    const show = data.tv_results[0];
    keepId(imdbId, 'tmdb', tmdbIdOf(show.id));
    const year = show.first_air_date?.match(/^\d{4}/)?.[0];
    return {
      id: show.id, title: show.name, year,
      original: originalOf(show.original_name, show.original_language),
      originalLanguage: normalizeOriginalLanguage(show.original_language),
      isAnimation: isAnimationGenres(show.genre_ids),
    };
  }

  console.warn(`⚠️  No TMDB ${type} result found for ${imdbId}`);
  return null;
}

/**
 * Map a numeric TMDB id to its external ids (IMDB, plus TVDB for series) via
 * /3/{movie|tv}/{id}/external_ids. Drives the tmdb: Stremio prefix, which
 * delegates to the imdb or tvdb pipeline; a film TMDB answers has neither is
 * searched by its TMDB number. Null when TMDB does not have the title or did
 * not answer, which says nothing of its ids.
 * No 401-retry: TMDB v3 keys / v4 tokens do not expire mid-session like the
 * TVDB bearer token. v3 api_key vs v4 bearer detection mirrors findOnTmdb.
 */
export async function resolveTmdbExternalIds(
  tmdbId: number,
  type: 'movie' | 'series'
): Promise<{ imdbId?: string; tvdbId?: number } | null> {
  const cacheKey = `tmdb:external:${type}:${tmdbId}`;
  const cached = idCache.get<{ imdbId?: string; tvdbId?: number }>(cacheKey);
  if (cached !== undefined) return cached;

  const apiKey = config.searchConfig?.tmdbApiKey;
  if (!apiKey) return null;
  const isReadAccessToken = apiKey.length > 40 || apiKey.startsWith('eyJ');
  const pathSeg = type === 'movie' ? 'movie' : 'tv';

  try {
    const response = await timeTitleRequest('TMDB', 'other IDs', () => axios.get(`https://api.themoviedb.org/3/${pathSeg}/${encodeURIComponent(tmdbId)}/external_ids`, {
      params: isReadAccessToken ? {} : { api_key: apiKey },
      headers: isReadAccessToken ? { Authorization: `Bearer ${apiKey}` } : {},
      timeout: 5000,
    }));
    const data = response.data ?? {};
    const imdbId = typeof data.imdb_id === 'string' && /^tt\d+$/.test(data.imdb_id) ? data.imdb_id : undefined;
    const tvdbId = typeof data.tvdb_id === 'number' && data.tvdb_id > 0 ? data.tvdb_id : undefined;
    const result = { imdbId, tvdbId };
    // Cache only positive results. A record with no external ids is left
    // uncached so it is re-checked next request (TMDB may add an imdb id later).
    if (imdbId || tvdbId) idCache.set(cacheKey, result);
    console.log(`🆔 TMDB external ids: ${pathSeg} id=${tmdbId}${imdbId ? ` imdb=${imdbId}` : ''}${tvdbId ? ` tvdb=${tvdbId}` : ''}`);
    return result;
  } catch (error: any) {
    const status = error.response?.status;
    if (status === 404) {
      console.warn(`⚠️  TMDB record not found: ${pathSeg} id=${tmdbId} (404)`);
      return null;
    }
    console.warn(`⚠️  TMDB external-ids error: ${pathSeg} id=${tmdbId}: ${status || (error as Error).message}`);
    return null;
  }
}

/**
 * Resolve the canonical movie title for an IMDB ID via TMDB.
 * Stremio's Cinemeta sometimes returns truncated or incorrect titles
 * (e.g. truncated or missing subtitle portions of full titles).
 * TMDB titles match what release groups actually use, improving text search accuracy.
 * For TV shows, use resolveTitleFromTvdb() instead.
 *
 * Returns null if TMDB API key isn't configured or the lookup fails.
 */
export async function resolveTitleFromTmdb(
  imdbId: string,
  type: 'movie' | 'series'
): Promise<{ title: string; year?: string; original?: TmdbOriginal; originalLanguage?: string; isAnimation?: boolean } | null> {
  const titleCacheKey = `title:tmdb:${imdbId}`;
  const cachedTitle = idCache.get<string>(titleCacheKey);
  if (cachedTitle) {
    const cachedYear = idCache.get<string>(`year:tmdb:${imdbId}`);
    const cachedOrigLang = idCache.get<string>(`originalLang:tmdb:${imdbId}`);
    console.log(`🎯 TMDB title cache hit: ${imdbId} → "${named(cachedTitle)}"`);
    return {
      title: cachedTitle, year: cachedYear,
      original: idCache.get<TmdbOriginal>(`original:tmdb:${imdbId}`),
      originalLanguage: cachedOrigLang || undefined,
      isAnimation: idCache.get<boolean>(`isAnimation:tmdb:${imdbId}`),
    };
  }

  try {
    const result = await findOnTmdb(imdbId, type);
    if (!result?.title) return null;

    idCache.set(titleCacheKey, result.title);
    if (result.year) {
      idCache.set(`year:tmdb:${imdbId}`, result.year);
    }
    if (result.original) idCache.set(`original:tmdb:${imdbId}`, result.original);
    idCache.set(`originalLang:tmdb:${imdbId}`, result.originalLanguage ?? '');
    if (result.isAnimation !== undefined) idCache.set(`isAnimation:tmdb:${imdbId}`, result.isAnimation);

    console.log(`🎯 TMDB title resolved: ${imdbId} → "${named(result.title)}"`);
    return { title: result.title, year: result.year, original: result.original, originalLanguage: result.originalLanguage, isAnimation: result.isAnimation };
  } catch (error) {
    console.warn(`⚠️  Failed to resolve TMDB title for ${imdbId}:`, (error as Error).message);
    return null;
  }
}

/** A film's details on TMDB, with its release dates and alternative titles: one request. */
async function fetchTmdbFilm(tmdbId: number, apiKey: string): Promise<any> {
  const isReadAccessToken = apiKey.length > 40 || apiKey.startsWith('eyJ');
  const response = await timeTitleRequest('TMDB', 'film', () => axios.get(`https://api.themoviedb.org/3/movie/${encodeURIComponent(tmdbId)}`, {
    params: {
      append_to_response: 'release_dates,alternative_titles',
      ...(isReadAccessToken ? {} : { api_key: apiKey }),
    },
    headers: isReadAccessToken ? { Authorization: `Bearer ${apiKey}` } : {},
    timeout: 5000,
  }));
  return response.data;
}

/**
 * The year of a film's earliest release, when it falls before the primary (theatrical) date's.
 * The movie search-year resolver prefers it, since that is the year IMDB shows and release groups tag.
 */
function premiereYearOf(film: any): string | undefined {
  const primaryYear = film?.release_date?.match(/^\d{4}/)?.[0];
  const regions = film?.release_dates?.results;
  if (!primaryYear || !Array.isArray(regions)) return undefined;
  let earliest: string | undefined;
  for (const region of regions) {
    if (!Array.isArray(region?.release_dates)) continue;
    for (const d of region.release_dates) {
      const rd = d?.release_date;
      if (typeof rd === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rd) && (!earliest || rd < earliest)) earliest = rd;
    }
  }
  const earliestYear = earliest?.slice(0, 4);
  return earliestYear && earliestYear < primaryYear ? earliestYear : undefined;
}

/** A film's alternative titles in its details, each as often as TMDB lists it; undefined when they hold no list. */
function alternativeTitlesOf(film: any): string[] | undefined {
  const alternatives = film?.alternative_titles?.titles;
  return Array.isArray(alternatives)
    ? alternatives.map((a: { title?: unknown }) => a?.title).filter((t): t is string => typeof t === 'string' && t.trim() !== '')
    : undefined;
}

/** A film's length in its details, in seconds. */
const filmSecondsOf = (film: any): number | undefined => (typeof film?.runtime === 'number' && film.runtime > 0 ? film.runtime * 60 : undefined);

/** A film as TMDB has it under its own number. */
export interface TmdbFilm {
  title: string; year?: string; original?: TmdbOriginal; originalLanguage?: string; isAnimation?: boolean;
  runtime?: number; premiereYear?: string; alternativeTitles: string[];
}

/** A film by its TMDB number, for one TMDB knows no IMDb ID of: all the title lookup reads of a film, in one request, kept
 *  a day. Null when TMDB does not have it, has no key or fails. */
export async function resolveFilmByTmdbNumber(tmdbId: number): Promise<TmdbFilm | null> {
  const cacheKey = `film:tmdb:${tmdbId}`;
  const cached = idCache.get<TmdbFilm>(cacheKey);
  if (cached !== undefined) return cached;
  const apiKey = config.searchConfig?.tmdbApiKey;
  if (!apiKey) return null;
  try {
    const details = await fetchTmdbFilm(tmdbId, apiKey);
    if (typeof details?.title !== 'string' || !details.title.trim()) return null;
    const film: TmdbFilm = {
      title: details.title,
      year: details.release_date?.match(/^\d{4}/)?.[0],
      original: originalOf(details.original_title, details.original_language),
      originalLanguage: normalizeOriginalLanguage(details.original_language),
      isAnimation: isAnimationGenres(Array.isArray(details.genres) ? details.genres.map((g: any) => g?.id) : undefined),
      runtime: filmSecondsOf(details),
      premiereYear: premiereYearOf(details),
      alternativeTitles: alternativeTitlesOf(details) ?? [],
    };
    idCache.set(cacheKey, film);
    console.log(`🎯 TMDB film resolved: tmdb:${tmdbId} → "${named(film.title)}"`);
    return film;
  } catch (error) {
    console.warn(`⚠️  Failed to resolve TMDB film tmdb:${tmdbId}:`, (error as Error).message);
    return null;
  }
}

/**
 * Resolve movie runtime in seconds from TMDB detail endpoint.
 * Requires an extra API call to /3/movie/{id} since /find doesn't include runtime.
 * The same request also pulls release_dates (append_to_response), so it records the
 * premiere year (earliest release, when earlier than the theatrical date) under
 * `premiereYear:tmdb:{imdbId}` for getCachedPremiereYear to read, and the film's alternative titles under
 * `altTitles:tmdb:{imdbId}` for getCachedAlternativeTitles (Search Flow's extra proof): no request of their own.
 */
export async function resolveRuntimeFromTmdb(imdbId: string): Promise<number | undefined> {
  const cacheKey = `runtime:tmdb:${imdbId}`;
  const cached = idCache.get<number>(cacheKey);
  if (cached !== undefined) return cached;

  const apiKey = config.searchConfig?.tmdbApiKey;
  if (!apiKey) return undefined;

  try {
    // Get TMDB ID (likely already cached from title resolution)
    const tmdbResult = await findOnTmdb(imdbId, 'movie');
    if (!tmdbResult) return undefined;

    const film = await fetchTmdbFilm(tmdbResult.id, apiKey);
    // Stored under its own key for getCachedPremiereYear.
    const premiereYear = premiereYearOf(film);
    if (premiereYear) idCache.set(`premiereYear:tmdb:${imdbId}`, premiereYear);
    const names = alternativeTitlesOf(film);
    if (names) idCache.set(`altTitles:tmdb:${imdbId}`, names);

    const seconds = filmSecondsOf(film);
    if (seconds) {
      idCache.set(cacheKey, seconds);
      console.log(`🎯 TMDB runtime: ${imdbId}${aboutTitle(` → ${seconds / 60}min`)}`);
      return seconds;
    }
  } catch (error) {
    console.warn(`⚠️  Failed to resolve TMDB runtime for ${imdbId}:`, (error as Error).message);
  }
  return undefined;
}

/**
 * An episode's own length on TMDB in seconds (the runtime of `/tv/{id}/season/{s}/episode/{e}`), the one a Source
 * clearly shorter goes last against, asked while the search runs. Undefined when TMDB has no number for that very
 * episode (none given, or no such episode), has no key or fails: no length check then. The show's TMDB id is the one
 * the Title lookup got; without one TMDB is not asked again for it.
 */
export async function resolveEpisodeRuntimeFromTmdb(imdbId: string, season: number, episode: number): Promise<number | undefined> {
  const cacheKey = `episodeRuntime:tmdb:${imdbId}:${season}:${episode}`;
  const cached = idCache.get<number>(cacheKey);
  if (cached !== undefined) return cached;
  const apiKey = config.searchConfig?.tmdbApiKey;
  if (!apiKey || !/^tt\d+$/.test(imdbId)) return undefined;
  try {
    const id = knownIds(imdbId).tmdb?.idValue;
    if (!id) return undefined;
    const isReadAccessToken = apiKey.length > 40 || apiKey.startsWith('eyJ');
    const response = await timeTitleRequest('TMDB', 'episode length', () => axios.get(`https://api.themoviedb.org/3/tv/${encodeURIComponent(id)}/season/${season}/episode/${episode}`, {
      params: isReadAccessToken ? {} : { api_key: apiKey },
      headers: isReadAccessToken ? { Authorization: `Bearer ${apiKey}` } : {},
      timeout: 5000,
    }));
    const runtime = response.data?.runtime;
    if (typeof runtime === 'number' && runtime > 0) {
      const seconds = runtime * 60;
      idCache.set(cacheKey, seconds);
      console.log(`🎯 TMDB episode runtime: ${imdbId} S${season}E${episode}${aboutTitle(` → ${runtime}min`)}`);
      return seconds;
    }
  } catch (error) {
    // A 404 is TMDB having no such episode: no number, said by nothing.
    if ((error as { response?: { status?: number } }).response?.status !== 404) {
      console.warn(`⚠️  Failed to resolve TMDB episode runtime for ${imdbId} S${season}E${episode}:`, (error as Error).message);
    }
  }
  return undefined;
}

/**
 * A show's alternative titles on TMDB (`/tv/{id}/alternative_titles`), every one TMDB lists (a country may give a name
 * twice: as often as given, the most common counted so). Asked for a foreign show the title lookup may name by them;
 * the show's TMDB id is the one its /find recorded. [] when TMDB has none, has no key or fails.
 */
export async function resolveTvAlternativeTitlesFromTmdb(imdbId: string): Promise<string[]> {
  const cacheKey = `tvAltTitles:tmdb:${imdbId}`;
  const cached = idCache.get<string[]>(cacheKey);
  if (cached !== undefined) return cached;
  const apiKey = config.searchConfig?.tmdbApiKey;
  const id = idCache.get<{ idValue: string }>(`id:${imdbId}:tmdb`)?.idValue;
  if (!apiKey || !id) return [];
  const isReadAccessToken = apiKey.length > 40 || apiKey.startsWith('eyJ');
  try {
    const response = await timeTitleRequest('TMDB', 'other names', () => axios.get(`https://api.themoviedb.org/3/tv/${encodeURIComponent(id)}/alternative_titles`, {
      params: isReadAccessToken ? {} : { api_key: apiKey },
      headers: isReadAccessToken ? { Authorization: `Bearer ${apiKey}` } : {},
      timeout: 5000,
    }));
    const results = response.data?.results;
    const names = Array.isArray(results)
      ? results.map((a: { title?: unknown }) => a?.title).filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      : [];
    idCache.set(cacheKey, names);
    return names;
  } catch (error) {
    console.warn(`⚠️  Failed to resolve TMDB alternative titles for ${imdbId}:`, (error as Error).message);
    return [];
  }
}

/** A film's alternative titles on TMDB, recorded by resolveRuntimeFromTmdb, each as often as TMDB lists it (the
 *  most given first); [] when it has none or was not asked. */
export function getCachedAlternativeTitles(imdbId: string): string[] {
  return idCache.get<string[]>(`altTitles:tmdb:${imdbId}`) ?? [];
}

/**
 * Earliest-release ("premiere") year recorded by resolveRuntimeFromTmdb, set only
 * when it predates the primary/theatrical date. Used by the movie search-year
 * resolver to prefer the year IMDB shows. Returns undefined when there is no earlier release.
 */
export function getCachedPremiereYear(imdbId: string): string | undefined {
  return idCache.get<string>(`premiereYear:tmdb:${imdbId}`);
}

/**
 * Detect if a TV show has a remake/reboot by searching TVDB for shows with the same title.
 * Returns true if 2+ results share the same normalized title with different years.
 * Cached for 24 hours since remake status doesn't change.
 * Undefined, never a "no", when TVDB gave no answer: no key, or the request failed, now or within the last minute
 * (year-only filtering still applies).
 */
export async function detectRemake(title: string): Promise<boolean | undefined> {
  const cacheKey = `remake:${title.toLowerCase()}`;
  const cached = idCache.get<{ remake: boolean; years?: string[] }>(cacheKey);
  if (cached !== undefined) {
    if (cached.remake) console.log(`🔄 Remake detected for "${named(title)}"${aboutTitle(`: ${cached.years?.join(', ') ?? '?'}`)} (cached)`);
    return cached.remake;
  }

  if (!config.searchConfig?.tvdbApiKey || failedLately(cacheKey)) return undefined;

  const token = await getTvdbToken();
  if (!token) {
    markFailed(cacheKey, 'noToken');
    return undefined;
  }

  try {
    const response = await timeTitleRequest('TVDB', 'remakes', () => axios.get('https://api4.thetvdb.com/v4/search', {
      params: { query: title, type: 'series' },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5000,
    }));

    const results = response.data?.data;
    if (!Array.isArray(results) || results.length < 2) {
      idCache.set(cacheKey, { remake: false });
      return false;
    }

    // Check if 2+ results share the same normalized title but have different years.
    // Strip parenthetical year suffixes like "(2003)" since TVDB often appends these to remakes.
    // Compare against translations.eng when present so non-English-primary shows
    // (e.g. anime returned under their Japanese name) match the English query title.
    const stripYearSuffix = (s: string) => s.replace(/\s*\(\d{4}\)\s*$/, '');
    const norm = (s: string) => stripYearSuffix(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const normalizedTarget = norm(title);
    const matchingShows = results.filter((r: any) => {
      const eng = (r.translations && typeof r.translations.eng === 'string' && r.translations.eng) || r.name || '';
      return norm(eng) === normalizedTarget;
    });

    if (matchingShows.length >= 2) {
      const years = [...new Set(matchingShows.map((r: any) => r.year).filter(Boolean))].sort() as string[];
      if (years.length >= 2) {
        console.log(`🔄 Remake detected for "${named(title)}"${aboutTitle(`: ${years.join(', ')}`)}`);
        idCache.set(cacheKey, { remake: true, years });
        return true;
      }
    }

    idCache.set(cacheKey, { remake: false });
    return false;
  } catch (error) {
    console.warn(`⚠️  Remake detection failed for "${named(title)}":`, (error as Error).message);
    markFailed(cacheKey);
    return undefined;
  }
}

/** What TVDB's search by IMDb ID finds. */
interface TvdbFound extends MaybeUnnamed { id: number; title: string; year?: string; aliases?: string[]; nativeTitle?: string; originalLanguage?: string }

/**
 * Shared TVDB /search/remoteid lookup — returns both the numeric ID and the canonical title.
 * Used by resolveFilmTvdbId() (a film's ID), resolveTitleFromTvdb() (a show's title) and resolveEpisodeCountFromTvdb()
 * (its episodes).
 * Requires bearer token auth.
 */
async function findOnTvdb(
  imdbId: string,
  type: 'movie' | 'series'
): Promise<TvdbFound | null> {
  const tvdbType = type === 'movie' ? 'movie' : 'series';

  const doSearch = async (token: string): Promise<TvdbFound | null> => {
    const response = await timeTitleRequest('TVDB', 'title', () => axios.get(`https://api4.thetvdb.com/v4/search/remoteid/${encodeURIComponent(imdbId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5000,
    }));

    const results = response.data?.data;
    if (results?.length > 0) {
      // /search/remoteid returns objects with typed fields: { series, movie, people, episode, company }
      for (const result of results) {
        const record = result[tvdbType];
        if (record?.id) {
          keepId(imdbId, 'tvdb', tvdbIdOf(record.id));
          const year = record.year ? String(record.year) : record.firstAired?.match(/^\d{4}/)?.[0];
          let title: string = record.name || '';
          const originalLang: string | undefined = record.originalLanguage;
          const nameTranslations: string[] = Array.isArray(record.nameTranslations) ? record.nameTranslations : [];
          // Substitute the English translation when TVDB's canonical title is in
          // a non-English language and an English translation exists. Release
          // groups publish in English regardless of the show's original locale,
          // so feeding the foreign-language canonical name into Newznab text
          // search produces zero hits. Gated by SEARCH_SWITCHES.tvdbPreferEnglishTitle.
          // A translation that fails (a 401 too) degrades to the original name for a
          // minute (`nameFailed`); the next search refreshes the token via the
          // existing retry path.
          const preferEnglish = SEARCH_SWITCHES.tvdbPreferEnglishTitle;
          // When force-English replaces the canonical title, retain the original
          // (native-language) form so other-names search can use both forms.
          // Only set when an actual substitution occurred and the two strings differ.
          let nativeTitle: string | undefined;
          let nameFailed = false;
          if (preferEnglish && title && originalLang && originalLang !== 'eng' && nameTranslations.includes('eng')) {
            const englishTitle = await fetchTvdbTranslation(record.id, tvdbType, 'eng', token);
            nameFailed = englishTitle === undefined;
            if (englishTitle && englishTitle !== title) {
              console.log(`\u{1F310} TVDB translation: ${tvdbType} id=${record.id} "${named(title)}" [${originalLang}] → "${named(englishTitle)}" [eng]`);
              nativeTitle = title;
              title = englishTitle;
            }
          }
          // Collect English aliases for the zero-result alias-fallback path.
          // Filter is intentionally permissive here (any well-formed eng entry
          // not equal to the resolved title); the substring + length-ratio
          // shape filter is applied downstream in titleResolver so this layer
          // keeps the raw candidate list available for callers that may want it.
          const titleNorm = title.toLowerCase().replace(/[^a-z0-9]/g, '');
          const aliasSet = new Set<string>();
          const aliases: string[] = [];
          if (Array.isArray(record.aliases)) {
            for (const entry of record.aliases) {
              if (!entry || typeof entry !== 'object') continue;
              if (typeof entry.language !== 'string' || entry.language !== 'eng') continue;
              if (typeof entry.name !== 'string' || entry.name.length === 0) continue;
              const norm = entry.name.toLowerCase().replace(/[^a-z0-9]/g, '');
              if (norm.length === 0 || norm === titleNorm || aliasSet.has(norm)) continue;
              aliasSet.add(norm);
              aliases.push(entry.name);
            }
          }
          console.log(`🔗 TVDB remoteid result: ${tvdbType} id=${record.id} name="${named(title || 'unknown')}"${aboutTitle(year ? ` (${year})` : '')}${aliases.length ? ` aliases=${aliases.length}` : ''}`);
          return { id: record.id, title, year, aliases: aliases.length ? aliases : undefined, nativeTitle, originalLanguage: normalizeOriginalLanguage(originalLang), ...(nameFailed ? { nameFailed } : {}) };
        }
      }
    }
    return null;
  };

  // First attempt with current token
  let token = await getTvdbToken();
  if (!token) return null;

  try {
    const result = await doSearch(token);
    if (result) return result;
  } catch (error: any) {
    // If 401 (expired token), clear cache and retry with fresh token
    if (error.response?.status === 401) {
      console.log('🔗 TVDB token expired, refreshing...');
      const newToken = await replaceTvdbToken(token);
      if (newToken) {
        try {
          const result = await doSearch(newToken);
          if (result) return result;
        } catch (retryError) {
          console.warn('⚠️  TVDB retry failed:', (retryError as Error).message);
        }
      }
    } else {
      const body = error.response?.data ? JSON.stringify(error.response.data).substring(0, 200) : '';
      console.warn(`⚠️  TVDB search error: ${error.response?.status || error.message}${body ? ' ' + body : ''}`);
    }
  }

  console.warn(`⚠️  No TVDB ${type} result found for ${imdbId}`);
  return null;
}

/**
 * Fetch a localized title for a TVDB record from `/translations/{lang}`.
 * Caches both successful lookups and known-empty translations (negative cache
 * via empty-string sentinel) so repeated searches don't repeatedly hit a 404
 * for shows whose `nameTranslations` claims a translation exists but the
 * detail endpoint returns nothing. Null when TVDB has none; undefined when the
 * request failed, now or within the last minute, which is never kept as "none".
 */
async function fetchTvdbTranslation(
  id: number,
  type: 'movie' | 'series' | 'episode',
  lang: string,
  token: string,
): Promise<string | null | undefined> {
  const cacheKey = `tvdb:translation:${type}:${id}:${lang}`;
  const cached = idCache.get<string>(cacheKey);
  if (cached !== undefined) return cached || null;
  if (failedLately(cacheKey)) return undefined;

  const pathSegment = type === 'movie' ? 'movies' : type === 'episode' ? 'episodes' : 'series';
  try {
    const response = await timeTitleRequest('TVDB', 'translation', () => axios.get(
      `https://api4.thetvdb.com/v4/${pathSegment}/${encodeURIComponent(id)}/translations/${encodeURIComponent(lang)}`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 5000 },
    ));
    const name = response.data?.data?.name;
    if (typeof name === 'string' && name.length > 0) {
      idCache.set(cacheKey, name);
      return name;
    }
  } catch (error: any) {
    if (error.response?.status !== 404) {
      console.warn(`⚠️  TVDB translation lookup failed for ${type} ${id}/${lang}: ${error.response?.status || error.message}`);
      markFailed(cacheKey);
      return undefined;
    }
  }
  idCache.set(cacheKey, '');
  return null;
}

// Slim TVDB record fetched by numeric ID. Used by the tvdb: Stremio prefix path
// where there's no IMDB id to drive the /search/remoteid lookup that findOnTvdb
// performs. Only the fields downstream callers actually use are included.
interface TvdbRecord extends MaybeUnnamed {
  title: string;
  year?: string;
  aliases?: string[];
  nativeTitle?: string;
  originalLanguage?: string;
  runtime?: number; // movies only; series runtime comes via episode data
}

// Dedup concurrent fetches for the same TVDB record. TVDB id namespaces are
// disjoint between movies and series, so keying by numeric id alone is safe.
const inFlightExtendedFetches = new Map<number, () => Promise<TvdbRecord | null>>();

/**
 * Fetch a TVDB record by numeric ID via /v4/{type}/{id}/extended. Distinct
 * from findOnTvdb(), which searches by IMDB remoteid. Drives the tvdb:
 * Stremio prefix path that arrives without an IMDB id.
 *
 * Cached for 24h, or a minute when its translation failed. Concurrent fetches
 * for the same id share a single in-flight promise.
 */
export async function fetchTvdbRecordById(
  tvdbId: number,
  type: 'movie' | 'series'
): Promise<TvdbRecord | null> {
  const cacheKey = `tvdb:record:${type}:${tvdbId}`;
  const cached = idCache.get<TvdbRecord>(cacheKey);
  if (cached !== undefined) {
    if (cached.nameFailed) lookupFailed();
    return cached;
  }

  const apiKey = config.searchConfig?.tvdbApiKey;
  if (!apiKey) return null;

  const existing = inFlightExtendedFetches.get(tvdbId);
  if (existing) return existing();

  const fetching = joinable(() => (async (): Promise<TvdbRecord | null> => {
    const pathSegment = type === 'movie' ? 'movies' : 'series';
    const url = `https://api4.thetvdb.com/v4/${pathSegment}/${encodeURIComponent(tvdbId)}/extended`;

    const doFetch = async (token: string): Promise<TvdbRecord | null> => {
      const response = await timeTitleRequest('TVDB', 'title', () => axios.get(url, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 5000,
      }));

      const data = response.data?.data;
      if (!data || typeof data !== 'object') return null;

      const rawTitle: string | undefined = typeof data.name === 'string' ? data.name : undefined;
      if (!rawTitle) {
        console.warn(`⚠️  TVDB record has no name: ${type} id=${tvdbId}`);
        return null;
      }

      const year: string | undefined = data.year
        ? String(data.year)
        : (typeof data.firstAired === 'string' ? data.firstAired.match(/^\d{4}/)?.[0] : undefined);

      // Scan remoteIds for an IMDB mapping. Log inline only; nothing depends
      // on it. Strict regex ensures we don't accept malformed strings.
      let foundImdb: string | undefined;
      const remoteIds = Array.isArray(data.remoteIds) ? data.remoteIds : [];
      for (const entry of remoteIds) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.sourceName !== 'string' || entry.sourceName !== 'IMDB') continue;
        if (typeof entry.id !== 'string' || !/^tt\d+$/.test(entry.id)) continue;
        foundImdb = entry.id;
        break;
      }

      // English-translation substitution. Mirrors the logic in findOnTvdb so
      // a non-English canonical title is replaced with the English form when
      // available, and the original is retained as nativeTitle.
      let title = rawTitle;
      let nativeTitle: string | undefined;
      let nameFailed = false;
      const originalLang: string | undefined = typeof data.originalLanguage === 'string' ? data.originalLanguage : undefined;
      const nameTranslations: string[] = Array.isArray(data.nameTranslations) ? data.nameTranslations : [];
      const preferEnglish = SEARCH_SWITCHES.tvdbPreferEnglishTitle;
      if (preferEnglish && originalLang && originalLang !== 'eng' && nameTranslations.includes('eng')) {
        const englishTitle = await fetchTvdbTranslation(tvdbId, type, 'eng', token);
        nameFailed = englishTitle === undefined;
        if (englishTitle && englishTitle !== title) {
          console.log(`\u{1F310} TVDB translation: ${type} id=${tvdbId} "${named(title)}" [${originalLang}] → "${named(englishTitle)}" [eng]`);
          nativeTitle = title;
          title = englishTitle;
        }
      }

      // English aliases. Same dedup + normalize approach as findOnTvdb.
      const titleNorm = title.toLowerCase().replace(/[^a-z0-9]/g, '');
      const aliasSet = new Set<string>();
      const aliases: string[] = [];
      if (Array.isArray(data.aliases)) {
        for (const entry of data.aliases) {
          if (!entry || typeof entry !== 'object') continue;
          if (typeof entry.language !== 'string' || entry.language !== 'eng') continue;
          if (typeof entry.name !== 'string' || entry.name.length === 0) continue;
          const norm = entry.name.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (norm.length === 0 || norm === titleNorm || aliasSet.has(norm)) continue;
          aliasSet.add(norm);
          aliases.push(entry.name);
        }
      }

      let runtime: number | undefined;
      if (type === 'movie' && typeof data.runtime === 'number' && data.runtime > 0) {
        runtime = data.runtime * 60; // minutes → seconds
      }

      const record: TvdbRecord = {
        title,
        year,
        aliases: aliases.length ? aliases : undefined,
        nativeTitle,
        originalLanguage: normalizeOriginalLanguage(originalLang),
        runtime,
        ...(nameFailed ? { nameFailed } : {}),
      };

      console.log(`🆔  TVDB record: ${type} id=${tvdbId} name="${named(title)}"${aboutTitle(year ? ` (${year})` : '')}${foundImdb ? ` [imdb=${foundImdb}]` : ''}${aliases.length ? ` aliases=${aliases.length}` : ''}`);
      return record;
    };

    // First attempt; refresh token on 401 and retry once.
    let token = await getTvdbToken();
    if (!token) return null;

    let result: TvdbRecord | null = null;
    try {
      result = await doFetch(token);
    } catch (error: any) {
      const status = error.response?.status;
      if (status === 404) {
        console.warn(`⚠️  TVDB record not found: ${type} id=${tvdbId} (404)`);
        return null;
      }
      if (status === 401) {
        console.log('🔗 TVDB token expired, refreshing...');
        const newToken = await replaceTvdbToken(token);
        if (newToken) {
          try {
            result = await doFetch(newToken);
          } catch (retryError: any) {
            const retryStatus = retryError.response?.status;
            if (retryStatus === 404) {
              console.warn(`⚠️  TVDB record not found: ${type} id=${tvdbId} (404)`);
              return null;
            }
            const body = retryError.response?.data ? JSON.stringify(retryError.response.data).substring(0, 200) : '';
            console.warn(`⚠️  TVDB record error: ${retryStatus || (retryError as Error).message}${body ? ' ' + body : ''}`);
            return null;
          }
        } else {
          return null;
        }
      } else {
        const body = error.response?.data ? JSON.stringify(error.response.data).substring(0, 200) : '';
        console.warn(`⚠️  TVDB record error: ${status || (error as Error).message}${body ? ' ' + body : ''}`);
        return null;
      }
    }

    // Cache then signal to other in-flight joiners via the finally below. Order
    // matters: setting the cache before clearing the in-flight slot ensures any
    // late joiner that misses the in-flight Map can still hit the cache.
    if (result) idCache.set(cacheKey, result, keepSeconds(result));
    return result;
  })().finally(() => {
    inFlightExtendedFetches.delete(tvdbId);
  }));

  inFlightExtendedFetches.set(tvdbId, fetching);
  return fetching();
}

/**
 * A film's TVDB ID, which the Title lookup does not ask for: TVDB's search by IMDb ID, its answer cached
 * (knownIds), with the film's name and year beside it. Null when TVDB does not know it, has no key or fails.
 */
export async function resolveFilmTvdbId(imdbId: string): Promise<ExternalId | null> {
  const result = await findOnTvdb(imdbId, 'movie');
  if (!result) return null;
  if (result.title) idCache.set(`title:${imdbId}`, result.title, keepSeconds(result));
  if (result.year) idCache.set(`year:tvdb:${imdbId}`, result.year);
  return tvdbIdOf(result.id);
}

/**
 * Resolve the canonical title for an IMDB ID via TVDB.
 * Primarily used for TV shows where TVDB titles closely match what release groups use.
 *
 * Returns null if TVDB API key isn't configured or the lookup fails.
 */
export async function resolveTitleFromTvdb(
  imdbId: string,
  type: 'movie' | 'series'
): Promise<Omit<TvdbFound, 'id'> | null> {
  const titleCacheKey = `title:${imdbId}`;
  const aliasesCacheKey = `aliases:tvdb:${imdbId}`;
  const nativeTitleCacheKey = `nativeTitle:tvdb:${imdbId}`;
  const origLangCacheKey = `originalLang:tvdb:${imdbId}`;
  const cached = idCache.get<string>(titleCacheKey);
  if (cached) {
    const cachedYear = idCache.get<string>(`year:tvdb:${imdbId}`);
    const cachedAliases = idCache.get<string[]>(aliasesCacheKey);
    const cachedNative = idCache.get<string>(nativeTitleCacheKey);
    const cachedOrigLang = idCache.get<string>(origLangCacheKey);
    console.log(`🎯 TVDB title cache hit: ${imdbId} → "${named(cached)}"`);
    return { title: cached, year: cachedYear, aliases: cachedAliases, nativeTitle: cachedNative || undefined, originalLanguage: cachedOrigLang || undefined };
  }

  const apiKey = config.searchConfig?.tvdbApiKey;
  if (!apiKey) return null;

  try {
    const result = await findOnTvdb(imdbId, type);
    if (!result?.title) return null;

    // The title's key is asked first, so its time is that of them all.
    idCache.set(titleCacheKey, result.title, keepSeconds(result));
    if (result.year) {
      idCache.set(`year:tvdb:${imdbId}`, result.year);
    }
    // Cache aliases (or empty array sentinel so we don't refetch on miss).
    idCache.set(aliasesCacheKey, result.aliases ?? []);
    // Cache native title (empty-string sentinel for known-no-substitution).
    idCache.set(nativeTitleCacheKey, result.nativeTitle ?? '');
    idCache.set(origLangCacheKey, result.originalLanguage ?? '');

    console.log(`🎯 TVDB title resolved: ${imdbId} → "${named(result.title)}"`);
    return { title: result.title, year: result.year, aliases: result.aliases, nativeTitle: result.nativeTitle, originalLanguage: result.originalLanguage, ...(result.nameFailed ? { nameFailed: true } : {}) };
  } catch (error) {
    console.warn(`⚠️  Failed to resolve TVDB title for ${imdbId}:`, (error as Error).message);
    return null;
  }
}

/** How long after a TVDB login its token is renewed, and after a failed one the login is tried again: fixed values, no
 *  settings. */
const TVDB_RENEW_MS = 20 * 3_600_000;
const TVDB_RETRY_MS = 3_600_000;

/** The TVDB login running now, shared by everyone who needs a token. */
let tvdbLogin: (() => Promise<string | null>) | null = null;
/** The renewals' next login, while Codename: Kaiju keeps the token fresh (`startTvdbTokenRenewals`). */
let renewals: { next?: NodeJS.Timeout } | undefined;

/**
 * Drop the TVDB token. Called when the TVDB key or PIN changes: the token belongs to the old one. A login still
 * running with the old one is left behind too (`logInToTvdb`), and while the token is kept fresh a new one is fetched at
 * once.
 */
export function clearTvdbToken(): void {
  idCache.del('tvdb:token');
  tvdbLogin = null;
  renewTvdbToken();
}

/**
 * Keep the TVDB token fresh from now on, so no title waits for a login: fetched now, in the background, and renewed
 * 20 h after each login, or tried again an hour after a failed one. The token in use stays in use until a new one has
 * come, for its 23 h at most. With no TVDB key nothing is asked. Returns what ends it, for the tests: the server keeps
 * at it until it stops.
 */
export function startTvdbTokenRenewals(): () => void {
  renewals = {};
  renewTvdbToken();
  return () => {
    clearTimeout(renewals?.next);
    renewals = undefined;
  };
}

/** Fetch a new token now, past the kept one, when the token is kept fresh and there is a key. */
function renewTvdbToken(): void {
  clearTimeout(renewals?.next);
  if (renewals && config.searchConfig?.tvdbApiKey) void logInToTvdb();
}

/** Get a TVDB bearer token: the one kept (23 h), else a login's, which concurrent callers share. */
export async function getTvdbToken(): Promise<string | null> {
  const cached = idCache.get<string>('tvdb:token');
  if (cached) {
    console.log('🔗 Using cached TVDB token');
    return cached;
  }
  return logInToTvdb();
}

/** Another token for one TVDB refused (401): the refused one is dropped, unless a new one has already taken its place. */
function replaceTvdbToken(refused: string): Promise<string | null> {
  if (idCache.get<string>('tvdb:token') === refused) idCache.del('tvdb:token');
  return getTvdbToken();
}

/** Log in to TVDB, or join the login running, and keep its token; the next renewal counts from its end. When the key or
 *  PIN changed meanwhile its token is not kept, and whoever waited for it gets the new key's. */
function logInToTvdb(): Promise<string | null> {
  if (tvdbLogin) return tvdbLogin();
  const login: () => Promise<string | null> = joinable(() => askTvdbForToken().then(token => {
    if (tvdbLogin !== login) return getTvdbToken();
    tvdbLogin = null;
    if (token) idCache.set('tvdb:token', token, 82800); // 23 hours
    if (renewals) {
      clearTimeout(renewals.next);
      renewals.next = setTimeout(renewTvdbToken, token ? TVDB_RENEW_MS : TVDB_RETRY_MS);
      renewals.next.unref();
    }
    return token;
  }));
  tvdbLogin = login;
  return login();
}

/** TVDB's answer to a login with the key and PIN set now: its token, or null when it gave none (the log says why). */
async function askTvdbForToken(): Promise<string | null> {
  const apiKey = config.searchConfig?.tvdbApiKey;
  if (!apiKey) {
    console.warn('⚠️  TVDB API key not configured');
    return null;
  }

  try {
    console.log('🔗 Requesting new TVDB token...');
    const response = await timeTitleRequest('TVDB', 'login', () => axios.post('https://api4.thetvdb.com/v4/login', tvdbLoginBody(apiKey, config.searchConfig?.tvdbPin), {
      timeout: 5000,
      headers: { 'Content-Type': 'application/json' },
    }));

    const token = response.data?.data?.token;
    if (token) {
      console.log('🔗 TVDB token obtained successfully');
      return token;
    }
    // Never log the response body: it can echo back account details.
    console.warn(`⚠️  TVDB login failed: no token in response (status ${response.status})`);
  } catch (error: any) {
    const status = error.response?.status;
    if (status) {
      console.warn(`⚠️  TVDB login failed (status ${status})`);
    } else {
      console.warn(`⚠️  TVDB login failed (network error: ${(error as Error).message})`);
    }
  }

  return null;
}

// ── Per-series TVDB episode cache ────────────────────────────────────
// One paginated all-episodes fetch per series populates seasonCounts (used for
// cumulative-episode math) and per-(season,episode) data (runtime, name,
// canonical absoluteNumber). Cache and Promise-dedup are keyed by TVDB numeric
// ID so the imdbId path and the direct-tvdbId path (used by anime requests
// without IMDB mappings) share the same cached data.
interface TvdbSeriesEpisodeData {
  seasonCounts: Record<number, number>;  // excludes S0 specials
  episodes: Record<number, Record<number, { id?: number; runtime?: number; name?: string; absoluteNumber?: number; nameTranslations?: string[]; aired?: string }>>;
}

// In-flight fetch deduplication: concurrent callers for the same TVDB ID
// share a single TVDB call. try/finally guarantees cleanup on every path
// (success, throw, cap hit) so future callers don't await a rejected promise.
const inFlightSeriesFetches = new Map<number, () => Promise<TvdbSeriesEpisodeData | undefined>>();

const TVDB_PAGINATION_CAP = 50;          // ~25K episodes worst case
const TVDB_PER_PAGE_TIMEOUT_MS = 5000;

interface SeriesEpisodeResult extends MaybeUnnamed {
  /** Episodes in the requested season; none for the specials (season 0), which count in nothing. */
  count?: number;
  runtime?: number;
  episodeName?: string;
  absoluteNumber?: number;
  priorSeasonsCount?: number;
  /** Air date of the targeted episode in `YYYY-MM-DD` form, when TVDB has it. Used by date-based query fallbacks. */
  episodeAired?: string;
}

/**
 * Fetch an entire series' episode list from TVDB by numeric series ID and
 * shape it into seasonCounts + per-(season,episode) data. Paginated via
 * links.next. On 401 mid-pagination, refreshes the token and retries the
 * failed page once; any other error aborts and returns undefined.
 */
async function fetchTvdbSeriesEpisodesByTvdbId(tvdbId: number, logLabel: string): Promise<TvdbSeriesEpisodeData | undefined> {
  const seasonCounts: Record<number, number> = {};
  const episodes: Record<number, Record<number, { runtime?: number; name?: string; absoluteNumber?: number }>> = {};
  let pageCount = 0;

  const baseUrl = `https://api4.thetvdb.com/v4/series/${encodeURIComponent(tvdbId)}/episodes/default`;
  let nextUrl: string | null = `${baseUrl}?page=0`;

  while (nextUrl) {
    if (pageCount >= TVDB_PAGINATION_CAP) {
      console.warn(`⚠️  TVDB episode pagination cap reached for ${named(logLabel)} (${TVDB_PAGINATION_CAP} pages), falling through to Cinemeta`);
      return undefined;
    }

    // Each page by the token kept now: the key can change while a long list is read.
    const token = await getTvdbToken();
    if (!token) return undefined;

    const pageUrl = nextUrl;
    let response: any;
    try {
      response = await timeTitleRequest('TVDB', 'episodes', () => axios.get(pageUrl, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: TVDB_PER_PAGE_TIMEOUT_MS,
      }), pageCount + 1);
    } catch (error: any) {
      if (error.response?.status === 401) {
        // Token expired mid-pagination. Refresh and retry this page once.
        console.log('🔗 TVDB token expired mid-pagination, refreshing');
        const fresh = await replaceTvdbToken(token);
        if (!fresh) return undefined;
        try {
          response = await timeTitleRequest('TVDB', 'episodes', () => axios.get(pageUrl, {
            headers: { Authorization: `Bearer ${fresh}` },
            timeout: TVDB_PER_PAGE_TIMEOUT_MS,
          }), pageCount + 1);
        } catch (retryError) {
          console.warn(`⚠️  TVDB episode fetch retry failed for ${named(logLabel)}:`, (retryError as Error).message);
          return undefined;
        }
      } else {
        console.warn(`⚠️  TVDB episode fetch failed for ${named(logLabel)} on page ${pageCount}:`, error.message);
        return undefined;
      }
    }

    const data = response.data?.data;
    if (!data || !Array.isArray(data.episodes)) {
      // Malformed page — abort rather than return partial data.
      return undefined;
    }

    for (const ep of data.episodes) {
      if (typeof ep.seasonNumber !== 'number' || ep.seasonNumber < 0) continue;
      if (typeof ep.number !== 'number' || ep.number <= 0) continue;
      // Per-episode entry is built for every aired season (including S0 specials,
      // whose own facts buildSeasonResult gives). seasonCounts excludes S0
      // because absolute numbering only counts aired episodes.
      const epEntry: { id?: number; runtime?: number; name?: string; absoluteNumber?: number; nameTranslations?: string[]; aired?: string } = {};
      if (typeof ep.id === 'number' && ep.id > 0) epEntry.id = ep.id;
      if (typeof ep.runtime === 'number' && ep.runtime > 0) epEntry.runtime = ep.runtime;
      if (typeof ep.name === 'string' && ep.name.length > 0) epEntry.name = ep.name;
      if (typeof ep.absoluteNumber === 'number' && ep.absoluteNumber > 0) epEntry.absoluteNumber = ep.absoluteNumber;
      if (Array.isArray(ep.nameTranslations)) {
        epEntry.nameTranslations = ep.nameTranslations.filter((s: any) => typeof s === 'string');
      }
      if (typeof ep.aired === 'string' && /^\d{4}-\d{2}-\d{2}/.test(ep.aired)) {
        epEntry.aired = ep.aired.slice(0, 10);
      }
      if (!episodes[ep.seasonNumber]) episodes[ep.seasonNumber] = {};
      episodes[ep.seasonNumber][ep.number] = epEntry;
      if (ep.seasonNumber > 0) {
        seasonCounts[ep.seasonNumber] = (seasonCounts[ep.seasonNumber] ?? 0) + 1;
      }
    }

    pageCount++;
    const linksNext = response.data?.links?.next;
    nextUrl = typeof linksNext === 'string' && linksNext.length > 0 ? linksNext : null;
  }

  if (pageCount === 0 || Object.keys(episodes).length === 0) {
    return undefined;
  }

  return { seasonCounts, episodes };
}

/**
 * Cache + Promise-dedup wrapper around fetchTvdbSeriesEpisodesByTvdbId.
 * Cache keyed by tvdbId so concurrent calls from the imdbId path and the
 * direct-tvdbId path share a single fetch when they target the same series.
 */
async function getOrFetchSeriesEpisodes(tvdbId: number, logLabel: string): Promise<TvdbSeriesEpisodeData | undefined> {
  const cacheKey = `tvdb:series:${tvdbId}`;
  const cached = idCache.get<TvdbSeriesEpisodeData>(cacheKey);
  if (cached !== undefined) return cached;

  let inflight = inFlightSeriesFetches.get(tvdbId);
  if (!inflight) {
    inflight = joinable(async () => {
      try {
        const data = await fetchTvdbSeriesEpisodesByTvdbId(tvdbId, logLabel);
        if (data) idCache.set(cacheKey, data);
        return data;
      } finally {
        inFlightSeriesFetches.delete(tvdbId);
      }
    });
    inFlightSeriesFetches.set(tvdbId, inflight);
  }
  return await inflight();
}

/**
 * Build the per-(season,episode) caller-facing result from cached series data.
 * When the targeted episode's name is non-Latin (e.g. anime returned under its
 * Japanese title) and an English translation is advertised, fetches the
 * English name so downstream remake-filter substring matching works against
 * the form release groups actually publish.
 * A special (season 0) has its own name, length and air date alone: it has no
 * number counted straight through and no seasons before it, and the other
 * specials' lengths say nothing of its own. Undefined for a season, or a
 * special, TVDB does not know.
 */
async function buildSeasonResult(data: TvdbSeriesEpisodeData, season: number, episode?: number): Promise<SeriesEpisodeResult | undefined> {
  const special = season === 0;
  const count = data.seasonCounts[season] ?? 0;
  const seasonEps = data.episodes[season] ?? {};
  if (special ? episode === undefined || !seasonEps[episode] : count === 0) return undefined;

  let runtime: number | undefined;
  let episodeName: string | undefined;
  let absoluteNumber: number | undefined;
  let episodeAired: string | undefined;
  let nameFailed = false;
  if (episode !== undefined) {
    const targetEp = seasonEps[episode];
    if (targetEp?.runtime) runtime = targetEp.runtime * 60;
    if (targetEp?.name) episodeName = targetEp.name;
    if (targetEp?.absoluteNumber) absoluteNumber = targetEp.absoluteNumber;
    if (targetEp?.aired) episodeAired = targetEp.aired;
    if (
      episodeName
      && targetEp?.id
      && targetEp.nameTranslations?.includes('eng')
      && /[^\x00-\x7F]/.test(episodeName)
    ) {
      const token = await getTvdbToken();
      const eng = token ? await fetchTvdbTranslation(targetEp.id, 'episode', 'eng', token) : undefined;
      nameFailed = eng === undefined;
      if (eng) episodeName = eng;
    }
  }
  if (!runtime && !special) {
    const runtimes = Object.values(seasonEps).map(e => e.runtime).filter((r): r is number => typeof r === 'number' && r > 0);
    if (runtimes.length > 0) {
      runtime = Math.round(runtimes.reduce((a, b) => a + b, 0) / runtimes.length) * 60;
    }
  }
  if (special) return { runtime, episodeName, episodeAired, ...(nameFailed ? { nameFailed } : {}) };
  let priorSeasonsCount = 0;
  for (const [s, c] of Object.entries(data.seasonCounts)) {
    const sn = Number(s);
    if (sn > 0 && sn < season) priorSeasonsCount += c;
  }
  return { count, runtime, episodeName, absoluteNumber, priorSeasonsCount, episodeAired, ...(nameFailed ? { nameFailed } : {}) };
}

function logEpisodeResult(label: string, season: number, result: SeriesEpisodeResult): void {
  const seasonStr = season.toString().padStart(2, '0');
  const runtimeStr = result.runtime ? ` (${Math.round(result.runtime / 60)}min)` : '';
  const nameStr = result.episodeName ? ` [${result.episodeName}]` : '';
  const absStr = result.absoluteNumber ? ` [abs E${result.absoluteNumber}]` : '';
  const airedStr = result.episodeAired ? ` [aired ${result.episodeAired}]` : '';
  console.log(`🔗 TVDB episode count: ${named(label)} S${seasonStr}${aboutTitle(`${result.count === undefined ? '' : ` → ${result.count} episodes`}${runtimeStr}`)}${named(nameStr)}${absStr}${airedStr}`);
}

/**
 * Resolve series-level TVDB episode data via IMDB ID. Returns:
 *   - count: episodes in the requested season (none for the specials, season 0)
 *   - runtime: requested episode's runtime in seconds, else season average
 *   - episodeName: requested episode's title (used by remake/version detection)
 *   - absoluteNumber: canonical absolute episode number when TVDB has it set
 *   - priorSeasonsCount: cumulative episodes across seasons before the requested one
 *
 * One paginated TVDB call per series populates the cache for all season
 * queries against that series, so multi-season searches make one TVDB call
 * instead of N.
 */
export async function resolveEpisodeCountFromTvdb(
  imdbId: string,
  season: number,
  episode?: number
): Promise<SeriesEpisodeResult | undefined> {
  const apiKey = config.searchConfig?.tvdbApiKey;
  if (!apiKey) return undefined;

  const tvdbResult = await findOnTvdb(imdbId, 'series');
  if (!tvdbResult) return undefined;

  let data: TvdbSeriesEpisodeData | undefined;
  try {
    data = await getOrFetchSeriesEpisodes(tvdbResult.id, imdbId);
  } catch (error) {
    console.warn(`⚠️  TVDB episode count lookup failed for ${imdbId} S${season}:`, (error as Error).message);
    return undefined;
  }
  if (!data) return undefined;

  const result = await buildSeasonResult(data, season, episode);
  if (!result) return undefined;

  logEpisodeResult(imdbId, season, result);
  return result;
}

/**
 * Resolve series-level TVDB episode data via a direct TVDB numeric ID. Used
 * by the anime synthetic-title path, where requests come in via a Kitsu/MAL/
 * AniList/AniDB prefix that resolves to a TVDB ID without an IMDB mapping.
 * Skips the IMDB → TVDB lookup that resolveEpisodeCountFromTvdb does.
 *
 * Cache and Promise-dedup are shared with the imdbId path via the TVDB ID,
 * so the same series is never fetched twice if hit from both paths.
 */
export async function resolveEpisodeCountFromTvdbId(
  tvdbId: number,
  season: number,
  episode?: number
): Promise<SeriesEpisodeResult | undefined> {
  const apiKey = config.searchConfig?.tvdbApiKey;
  if (!apiKey) return undefined;
  if (!Number.isFinite(tvdbId) || tvdbId <= 0) return undefined;

  const logLabel = `tvdb:${tvdbId}`;
  let data: TvdbSeriesEpisodeData | undefined;
  try {
    data = await getOrFetchSeriesEpisodes(tvdbId, logLabel);
  } catch (error) {
    console.warn(`⚠️  TVDB episode count lookup failed for ${named(logLabel)} S${season}:`, (error as Error).message);
    return undefined;
  }
  if (!data) return undefined;

  const result = await buildSeasonResult(data, season, episode);
  if (!result) return undefined;

  logEpisodeResult(logLabel, season, result);
  return result;
}
