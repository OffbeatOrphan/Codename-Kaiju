/**
 * Title lookup
 *
 * What Codename: Kaiju learns about a requested title before Kaiju Search asks the indexers, from its IMDb or TVDB id, or a
 * film's TMDB number: its
 * name and other names, year, episode counts and numbers, and whether it is anime. Cinemeta, TVDB and TMDB are asked
 * at once, each within a fixed 2 s, each fact from the best source that answered; for an anime, AniList too, once TMDB
 * names its original title.
 */

import axios from 'axios';
import NodeCache from 'node-cache';
import { resolveTitleFromTmdb, resolveTvAlternativeTitlesFromTmdb, resolveTitleFromTvdb, resolveEpisodeCountFromTvdb, resolveEpisodeCountFromTvdbId, resolveRuntimeFromTmdb, getCachedPremiereYear, getCachedAlternativeTitles, detectRemake, fetchTvdbRecordById, knownIds, resolveFilmTvdbId, resolveFilmByTmdbNumber, tmdbNumberOf, type ExternalId, type MaybeUnnamed, type TitleIds } from '../idResolver.js';
import { isStylizedTitle } from '../parsers/titleMatching.js';
import { isAnimeByImdbId, lookupByImdbId, lookupByTvdbId, getKitsuImdbEntries, getManamiByMalId, getManamiByKitsuId } from '../anime/animeDatabase.js';
import { rankOtherNames, rankForeignNames, isReleaseName, inLatinLetters, noOtherNames, spelling, ASKED_OTHER_NAMES, type OtherName, type OtherNames, type NameAsk } from '../anime/otherNames.js';
import { anilistSeason, type AnilistEntry } from '../anime/anilist.js';
import { seasonEntry } from '../anime/animeNumbering.js';
import { logTitleLookup, timeTitleRequest } from '../utils/stepTiming.js';
import { joinable } from '../utils/failedLookups.js';
import type { NameFrom } from './kaijuSearch.js';
import type { TmdbOriginal } from '../idResolver.js';
import { aboutTitle, named } from '../utils/appLog.js';

export interface ResolvedTitleInfo {
  /** Final title to use for search (TVDB/TMDB resolved, or Cinemeta fallback) */
  title: string;
  /** Cinemeta title (may differ from resolved title) */
  cinemetaTitle: string;
  /** Release year */
  year?: string;
  /** Country of origin */
  country?: string;
  /** Original language of the title (ISO 639-1, e.g. 'en', 'fr', 'ja'), from TMDB or TVDB. Absent when unknown. */
  originalLanguage?: string;
  /** Genre list */
  genres?: string[];
  /** Number of episodes in the requested season */
  episodesInSeason?: number;
  /** Cumulative episode count across seasons before the requested one (excludes specials/season 0). Used by the absolute-numbering fallback. */
  priorSeasonsEpisodeCount?: number;
  /** Canonical absolute episode number from TVDB (when set for this episode). Tier-1 source for the absolute-numbering fallback. */
  absoluteEpisodeNumber?: number;
  /** Cumulative episode count across prior aired seasons from TVDB (excludes S0 specials). Tier-2 source when canonical isn't set. */
  tvdbPriorSeasonsCount?: number;
  /** The title's Other names: one ordered list, each name tagged with where
   *  it came from (what found a Source names it; Search memory keeps it with the name) and how Kaiju Search
   *  asks by it, and beside it whether they are asked at once and an anime's later season as AniList names it. */
  otherNames: OtherNames;
  /** Whether this content is detected as anime (offline anime lists, or Japanese Animation) */
  isAnime: boolean;
  /** Estimated runtime in seconds (from TMDB/TVDB/Cinemeta) for bitrate estimation */
  runtime?: number;
  /** A film's length on TMDB in seconds, the one a Source clearly shorter goes last against. None for a show:
   *  an episode's own comes while the search runs (`resolveEpisodeRuntimeFromTmdb`). */
  tmdbLength?: number;
  /** Episode name from TVDB (for remake/version detection via episode name cross-referencing) */
  episodeName?: string;
  /** Whether this show has a known remake/reboot (detected via TMDB search) */
  hasRemake?: boolean;
  /** Year extracted from parenthetical suffix in resolved title, e.g. "2003" from "Show (2003)" */
  titleYear?: string;
  /** Air date of the targeted episode in `YYYY-MM-DD` form, when TVDB has it. Used by the alias fallback to send date-formatted queries (e.g. `Jimmy Fallon 2024.05.21`) for shows whose releases are dated rather than season/episode-numbered. */
  episodeAired?: string;
  /** The title's TMDB and TVDB IDs, as far as the places asked gave them: Kaiju Search asks by them and looks none of
   *  them up again. A place that missed its limit, failed or does not know the title gives none. */
  ids: TitleIds;
  /** When a source of this lookup missed its limit: resolves once each has answered or failed, true when one
   *  brought facts, which are kept for the title's next request; a list asked without them is then searched again. */
  lateFacts?: Promise<boolean>;
}

/** The Title lookup's limit per source: a fixed value, no setting. */
export const LOOKUP_LIMIT_MS = 2000;

/** Answers that came after their limit, kept for the title's next request (24 h, as the lookups' own caches). */
const lateAnswers = new NodeCache({ stdTTL: 86400, useClones: false });
/** One source's ask still running: its answer, and whether it came after its limit (kept then for the next request). */
interface Running<T> { answer: () => Promise<T | undefined>; late: boolean }
/** The asks still running, so a request that comes meanwhile joins one rather than asking again. */
const running = new Map<string, Running<unknown>>();

/** Start asking one source (`id` is `<source>:<key>`), kept in `running` until it answers; a failure is no answer, and
 *  an answer that came late is kept for the title's next request, unless its English name could not be asked: the
 *  lookup itself keeps that one, for a minute. */
function startAsk<T>(source: string, key: string, id: string, ask: () => Promise<T | null | undefined>): Running<T> {
  const started: Running<T> = {
    answer: joinable(() => ask().then(v => v ?? undefined, (error: Error) => {
      console.warn(`⚠️  Title lookup: ${source} failed for ${named(key)}: ${error?.message ?? error}`);
      return undefined;
    })),
    late: false,
  };
  running.set(id, started);
  void started.answer().then(v => {
    running.delete(id);
    if (started.late && v !== undefined && !(v as MaybeUnnamed).nameFailed) {
      lateAnswers.set(id, v);
      console.log(`⏱️  Title lookup: ${source} answered late for ${named(key)}; kept for the title's next request`);
    }
  });
  return started;
}

/** The sources of one title lookup that missed their limit, and each one's answer: true when it brought facts. */
interface Missed { sources: Set<string>; answers: Promise<boolean>[] }

/**
 * Ask one source for a title, waiting no later than `deadline` (ms since the epoch). A source that misses it keeps
 * running and its answer is kept for the title's next request, never waited for (`missed` names it); a failure or no
 * answer is undefined.
 */
async function askSource<T>(source: string, key: string, deadline: number, ask: () => Promise<T | null | undefined>, missed?: Missed): Promise<T | undefined> {
  const id = `${source}:${key}`;
  const askedAt = Date.now();
  const kept = lateAnswers.get<T>(id);
  if (kept !== undefined) {
    console.log(`⏱️  Title lookup: ${source}'s late answer for ${named(key)} used`);
    logTitleLookup(0, source);
    return kept;
  }
  // The ask already running for this source and key, joined; else a new one.
  const entry = (running.get(id) as Running<T> | undefined) ?? startAsk(source, key, id, ask);
  const answer = entry.answer();
  let timer: NodeJS.Timeout | undefined;
  let inTime = true;
  const limit = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      inTime = false;
      entry.late = true;
      missed?.sources.add(source);
      missed?.answers.push(answer.then(v => v !== undefined));
      console.warn(`⏱️  Title lookup: ${source} missed its ${LOOKUP_LIMIT_MS / 1000} s for ${named(key)}; its facts are left out`);
      resolve(undefined);
    }, Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([answer, limit]);
  } finally {
    clearTimeout(timer);
    logTitleLookup(Date.now() - askedAt, source, inTime);
  }
}

/** A film's TVDB ID, which the Title lookup does not ask for: Kaiju Search asks it here, within the same limit a source
 *  has; an ID that comes later is kept for the film's next search. */
export const lookUpFilmTvdbId = (imdbId: string): Promise<ExternalId | undefined> =>
  askSource('TVDB', `movie:${imdbId}`, Date.now() + LOOKUP_LIMIT_MS, () => resolveFilmTvdbId(imdbId));

/** TVDB's details of a show's season and episode, by its TVDB ID. */
const askTvdbEpisodes = (tvdbId: number, season: number, episode: number | undefined, deadline: number, missed: Missed) =>
  askSource('TVDB episodes', `tvdb:${tvdbId}:${season}:${episode}`, deadline, () => resolveEpisodeCountFromTvdbId(tvdbId, season, episode), missed);

interface CinemetaFacts { title: string; year?: string; country?: string; genres?: string[]; episodesInSeason?: number; priorSeasonsEpisodeCount?: number; runtime?: number }

/** Cinemeta's meta for a title (Stremio's own, no key), or null when it has none. */
async function fetchCinemetaMeta(type: string, imdbId: string): Promise<any | null> {
  const response = await timeTitleRequest('Cinemeta', 'title', () => axios.get(`https://v3-cinemeta.strem.io/meta/${encodeURIComponent(type)}/${encodeURIComponent(imdbId)}.json`, { timeout: 5000 }));
  const meta = response.data?.meta;
  return meta?.name ? meta : null;
}

/** The facts Cinemeta's meta gives for a title (and the requested season). */
function cinemetaFacts(meta: any, imdbId: string, season?: number): CinemetaFacts {
  const year = meta.releaseInfo?.match(/^\d{4}/)?.[0] || meta.year?.toString();
  const country = meta.country || undefined;
  const genres: string[] | undefined = Array.isArray(meta.genres) ? meta.genres : undefined;
  // Count episodes in the requested season + cumulative count of prior seasons
  // (skipping specials at season 0). The prior count feeds the absolute-
  // numbering fallback in the orchestrator.
  let episodesInSeason: number | undefined;
  let priorSeasonsEpisodeCount: number | undefined;
  if (season !== undefined && Array.isArray(meta.videos)) {
    episodesInSeason = meta.videos.filter((v: any) => v.season === season).length;
    if (episodesInSeason === 0) episodesInSeason = undefined;
    priorSeasonsEpisodeCount = meta.videos.filter((v: any) => v.season > 0 && v.season < season).length;
  }
  // Parse runtime (e.g. "148 min" → 8880 seconds)
  let runtime: number | undefined;
  if (meta.runtime) {
    const mins = parseInt(String(meta.runtime), 10);
    if (mins > 0) runtime = mins * 60;
  }
  console.log(`🎯 Resolved ${imdbId} → "${named(meta.name)}"${aboutTitle(` (${year || 'unknown year'}, ${country || 'unknown country'})${episodesInSeason ? ` [S${season}: ${episodesInSeason} episodes]` : ''}${genres ? ` [${genres.join(', ')}]` : ''}${runtime ? ` [${Math.round(runtime / 60)}min]` : ''}`)}`);
  return { title: meta.name, year, country, genres, episodesInSeason, priorSeasonsEpisodeCount, runtime };
}

/** What TMDB gives a title: its name, year and original title, for a film its runtime and premiere year, and its
 *  alternative titles (a film's always; a show's when it is foreign, an anime's too). */
interface TmdbFacts { title?: string; year?: string; original?: TmdbOriginal; originalLanguage?: string; isAnimation?: boolean; runtime?: number; premiereYear?: string; alternativeTitles?: string[] }

/** Where each other name of an anime or a foreign title came from, once its names are ranked: the
 *  ranked names' places, the asked ones first, in place of every name before. */
function rankedOrigins(origins: Record<string, NameFrom>, asked: OtherName[], known: OtherName[]): void {
  for (const name of Object.keys(origins)) delete origins[name];
  for (const n of [...asked, ...known]) if (!(n.name in origins)) origins[n.name] = n.from;
}

/** Whether TMDB's original title is in another language than English: the title is foreign. */
const isForeign = (original: TmdbOriginal | undefined): boolean => !!original?.language && original.language !== 'en';

async function askTmdb(type: string, imdbId: string): Promise<TmdbFacts | null> {
  if (type !== 'movie') {
    const named = await resolveTitleFromTmdb(imdbId, 'series');
    // A foreign show's alternative titles, asked by from the start, and an anime's, among its other names
    // (TMDB's names are not skipped for anime: an anime's original language is Japanese).
    if (!named || !isForeign(named.original)) return named;
    return { ...named, alternativeTitles: await resolveTvAlternativeTitlesFromTmdb(imdbId) };
  }
  const tmdbId = tmdbNumberOf(imdbId);
  if (tmdbId !== undefined) return resolveFilmByTmdbNumber(tmdbId);
  const [named, runtime] = await Promise.all([resolveTitleFromTmdb(imdbId, 'movie'), resolveRuntimeFromTmdb(imdbId)]);
  if (!named && !runtime) return null;
  return { ...named, runtime, premiereYear: getCachedPremiereYear(imdbId), alternativeTitles: getCachedAlternativeTitles(imdbId) };
}

/**
 * Whether metadata says anime when the offline anime lists do not know the title:
 * Animation (TMDB's Animation genre or Cinemeta's genres) whose TMDB original language is Japanese;
 * when TMDB gave no original language (no key, down, or missed its limit), fall back to Cinemeta's
 * primary (first) country being Japan so a co-production listing Japan as a secondary country is not anime.
 */
function isAnimeMeta(meta: any, tmdb?: TmdbFacts): boolean {
  const isAnimation = Boolean(
    tmdb?.isAnimation ||
    (Array.isArray(meta?.genres) && meta.genres.some((g: unknown) => typeof g === 'string' && g.toLowerCase() === 'animation')),
  );
  if (!isAnimation) return false;
  if (tmdb?.original?.language) return tmdb.original.language === 'ja';
  const primaryCountry = typeof meta?.country === 'string' ? meta.country.split(',')[0].trim().toLowerCase() : '';
  return primaryCountry === 'japan';
}

/** A title's English names in the facts' precedence: TVDB's, TMDB's, then Cinemeta's (`cinemeta`, '' for none). */
function englishNames(tvdb: { title?: string } | undefined, tmdb: TmdbFacts | undefined, cinemeta: string): OtherName[] {
  const names: OtherName[] = [];
  if (tvdb?.title) names.push({ name: tvdb.title, from: 'tvdb' });
  if (tmdb?.title) names.push({ name: tmdb.title, from: 'tmdb' });
  if (cinemeta) names.push({ name: cinemeta, from: 'cinemeta' });
  return names;
}

/**
 * The Title lookup: Cinemeta, TVDB and TMDB asked at once, each bounded by a fixed 2 s; each fact
 * from the best source that answered (TV: TVDB, then TMDB, then Cinemeta; films: TMDB, then Cinemeta). Cinemeta is
 * the backstop that needs no key. Also resolves episode counts per season and detects anime content.
 */
export async function resolveTitle(
  type: string,
  imdbId: string,
  season?: number,
  episode?: number,
  tvdbIdHint?: number,
): Promise<ResolvedTitleInfo> {
  const deadline = Date.now() + LOOKUP_LIMIT_MS;
  const missed: Missed = { sources: new Set(), answers: [] };
  // When tvdbIdHint is set the request arrived via the `tvdb:` Stremio prefix.
  // Skip Cinemeta + TMDB entirely (neither is reachable without an IMDB id) and
  // drive title/episode resolution directly from TVDB. Anime detection mirrors
  // the IMDB path's Fribb lookup, just keyed by tvdb id.
  let cinemetaTitle = '';
  let year: string | undefined;
  let country: string | undefined;
  let originalLanguage: string | undefined;
  let genres: string[] | undefined;
  let episodesInSeason: number | undefined;
  let priorSeasonsEpisodeCount: number | undefined;
  let runtime: number | undefined;
  let episodeName: string | undefined;
  let absoluteEpisodeNumber: number | undefined;
  let tvdbPriorSeasonsCount: number | undefined;
  let episodeAired: string | undefined;
  let isAnime = false;
  let resolvedTitle: string | null = null;
  let tvdbAliases: string[] | undefined;
  let tvdbNativeTitle: string | undefined;
  // Where the resolved title and the "Cinemeta" title came from: on the tvdb: path both are TVDB's.
  let resolvedFrom: NameFrom = 'tvdb';
  let cinemetaFrom: NameFrom = 'cinemeta';
  let tmdb: TmdbFacts | undefined;
  // TVDB's names of the title, kept for an anime's other names: its (English) name and its English aliases.
  let tvdbNames: { title?: string; aliases?: string[] } | undefined;
  // AniList's entry for the requested season, and the episode in it, with how many entries before it.
  let anilist: AnilistEntry | undefined;
  let anilistAt: { before: number; episode: number } | undefined;

  const takeEpisodes = (epData: Awaited<ReturnType<typeof resolveEpisodeCountFromTvdb>> | undefined) => {
    if (!epData) return;
    if (episodesInSeason && epData.count !== undefined && epData.count !== episodesInSeason) {
      console.log(`📌 TVDB episode count${aboutTitle(` (${epData.count})`)} differs from Cinemeta${aboutTitle(` (${episodesInSeason})`)} — using TVDB`);
    }
    if (epData.count !== undefined) episodesInSeason = epData.count;
    if (epData.runtime) runtime = epData.runtime;
    if (epData.episodeName) episodeName = epData.episodeName;
    if (epData.absoluteNumber) absoluteEpisodeNumber = epData.absoluteNumber;
    if (epData.priorSeasonsCount !== undefined) tvdbPriorSeasonsCount = epData.priorSeasonsCount;
    if (epData.episodeAired) episodeAired = epData.episodeAired;
  };

  if (tvdbIdHint !== undefined) {
    const kind = type === 'series' ? 'series' : 'movie';
    const [record, epData] = await Promise.all([
      askSource('TVDB', `tvdb:${kind}:${tvdbIdHint}`, deadline, () => fetchTvdbRecordById(tvdbIdHint, kind), missed),
      type === 'series' && season !== undefined
        ? askTvdbEpisodes(tvdbIdHint, season, episode, deadline, missed)
        : Promise.resolve(undefined),
    ]);
    if (!record) {
      console.warn(`⚠️  TVDB record not found for tvdb:${tvdbIdHint}`);
      return { title: '', cinemetaTitle: '', isAnime: false, otherNames: { ...noOtherNames(false), nameless: 'no name' }, ids: {}, ...lateFactsOf(missed) };
    }
    year = record.year;
    resolvedTitle = record.title;
    originalLanguage = record.originalLanguage;
    tvdbNames = { title: record.title, aliases: record.aliases };
    tvdbAliases = record.aliases;
    tvdbNativeTitle = record.nativeTitle;
    if (record.runtime) runtime = record.runtime;
    takeEpisodes(epData);
    console.log(`📌 Title: "${named(resolvedTitle)}"${aboutTitle(`${year ? ` (${year})` : ''}${episodesInSeason ? ` — ${episodesInSeason} eps in season` : ''}`)}`);

    // Mirror IMDB anime detection. Fribb-by-tvdb is the same primary signal the
    // imdb path uses. Fribb is an anime-only DB by
    // construction, so any hit implies isAnime regardless of whether a Kitsu
    // title is recoverable.
    const fribb = lookupByTvdbId(tvdbIdHint);
    if (fribb) {
      isAnime = true;
      if (fribb.kitsu_id) {
        const kitsuEntries = getKitsuImdbEntries(fribb.kitsu_id);
        if (kitsuEntries.length > 0 && kitsuEntries[0].title) {
          const originalTvdbTitle = resolvedTitle;
          resolvedTitle = kitsuEntries[0].title;
          resolvedFrom = 'kitsu';
          console.log(`🎌  Anime detected via Fribb tvdb-index, using Kitsu title "${named(resolvedTitle)}"`);
          // Preserve the TVDB title as a fallback search variant, matching the
          // imdb path's preservation of cinemetaTitle in additionalTitles.
          if (originalTvdbTitle && originalTvdbTitle !== resolvedTitle) {
            cinemetaTitle = originalTvdbTitle;
            cinemetaFrom = 'tvdb';
          }
        }
      }
    }
  } else {
    // Every source at once, each within the limit.
    const series = type === 'series';
    // A film with no IMDb ID (`tmdbFilmId`): TMDB alone knows it, by its number.
    const cinemetaAsk = tmdbNumberOf(imdbId) !== undefined ? Promise.resolve(undefined) : askSource('Cinemeta', `${type}:${imdbId}`, deadline, () => fetchCinemetaMeta(type, imdbId), missed);
    const tmdbAsk = askSource('TMDB', `${type}:${imdbId}`, deadline, () => askTmdb(type, imdbId), missed);
    // AniList, for an anime, as soon as TMDB names its original title, within the same limit: an anime the
    // offline lists know is asked at once, another once Cinemeta says it is one.
    anilistAt = series ? seasonEntry(lookupByImdbId(imdbId)?.tvdbId, season ?? 1, episode ?? 1) : { before: 0, episode: 1 };
    const at = anilistAt;
    const animeTmdb = isAnimeByImdbId(imdbId)
      ? tmdbAsk
      : Promise.all([cinemetaAsk, tmdbAsk]).then(([m, t]) => (isAnimeMeta(m, t) ? t : undefined));
    const anilistAsk = animeTmdb.then(t => (t?.original?.title
      ? askSource('AniList', `${imdbId}#${at.before}`, deadline, () => anilistSeason(imdbId, t.original!.title, t.year, series ? 'TV' : 'MOVIE', at.before), missed)
      : undefined));
    const [meta, tvdbTitle, tvdbEpisodes, tmdbFacts, anilistEntry] = await Promise.all([
      cinemetaAsk,
      series ? askSource('TVDB', `series:${imdbId}`, deadline, () => resolveTitleFromTvdb(imdbId, 'series'), missed) : Promise.resolve(undefined),
      series && season !== undefined
        ? askSource('TVDB episodes', `${imdbId}:${season}:${episode}`, deadline, () => resolveEpisodeCountFromTvdb(imdbId, season, episode), missed)
        : Promise.resolve(undefined),
      tmdbAsk,
      anilistAsk,
    ]);
    anilist = anilistEntry;
    tmdb = tmdbFacts;
    originalLanguage = tmdb?.originalLanguage ?? tvdbTitle?.originalLanguage;
    if (tvdbTitle) tvdbNames = { title: tvdbTitle.title, aliases: tvdbTitle.aliases };
    const cinemeta: CinemetaFacts = meta ? cinemetaFacts(meta, imdbId, season) : { title: '' };
    cinemetaTitle = cinemeta.title;
    country = cinemeta.country;
    genres = cinemeta.genres;
    episodesInSeason = cinemeta.episodesInSeason;
    priorSeasonsEpisodeCount = cinemeta.priorSeasonsEpisodeCount;
    runtime = cinemeta.runtime;
    // Each fact from the best source that answered: TV TVDB > TMDB > Cinemeta; films TMDB > Cinemeta.
    year = (series ? tvdbTitle?.year : undefined) ?? tmdb?.year ?? cinemeta.year;
    if (year !== cinemeta.year) console.log(`📅 Using ${series && tvdbTitle?.year ? 'TVDB' : 'TMDB'} year${aboutTitle(` ${year} (Cinemeta: ${cinemeta.year})`)}`);
    takeEpisodes(tvdbEpisodes);
    if (!series && tmdb?.runtime) runtime = tmdb.runtime;
    console.log(`📌 Title: "${named(cinemetaTitle)}"${aboutTitle(`${year ? ` (${year})` : ''}${country ? ` [${country}]` : ''}${episodesInSeason ? ` — ${episodesInSeason} eps in season` : ''}`)}`);

    // Anime detection — database lookup first (authoritative), then TMDB original language / Cinemeta fallback
    isAnime = isAnimeByImdbId(imdbId) || isAnimeMeta(meta, tmdb);

    // Canonical title
    // For anime: use Kitsu-IMDB title (series-level canonical name), not TVDB/TMDB's
    // (so tvdbNativeTitle never sets for anime; native-language alts via TVDB
    // don't apply to the anime path).
    // For non-anime: TVDB, then TMDB for TV; TMDB for films
    if (isAnime) {
      const fribb = lookupByImdbId(imdbId);
      if (fribb?.kitsu_id) {
        const kitsuEntries = getKitsuImdbEntries(fribb.kitsu_id);
        if (kitsuEntries.length > 0 && kitsuEntries[0].title) {
          resolvedTitle = kitsuEntries[0].title;
          resolvedFrom = 'kitsu';
          console.log(`🎌 Anime detected — using Kitsu title "${named(resolvedTitle)}" (Cinemeta: "${named(cinemetaTitle)}")`);
        }
      }
      if (!resolvedTitle) {
        // No Kitsu title: the English name, from the best place that gave one (TVDB, TMDB; Cinemeta's is the backstop).
        const english = englishNames(tvdbNames, tmdb, '').find(n => isReleaseName(n.name));
        if (english) {
          resolvedTitle = english.name;
          resolvedFrom = english.from;
        } else if (tmdbNumberOf(imdbId) !== undefined && tmdb?.title) {
          // Too short to be told by among other names, but the one name there is, as Cinemeta's is for other films.
          resolvedTitle = tmdb.title;
          resolvedFrom = 'tmdb';
        }
        console.log(`🎌 Anime detected — no Kitsu title found, using ${resolvedTitle ? `${resolvedFrom}'s` : 'Cinemeta\'s'} title "${named(resolvedTitle ?? cinemetaTitle)}"`);
      }
    } else {
      if (series && tvdbTitle?.title) {
        resolvedTitle = tvdbTitle.title;
      } else if (tmdb?.title) {
        resolvedTitle = tmdb.title;
        resolvedFrom = 'tmdb';
      }
      if (series) {
        tvdbAliases = tvdbTitle?.aliases;
        tvdbNativeTitle = tvdbTitle?.nativeTitle;
      }
    }
  }
  // The main name is in Latin letters: when the best place named
  // the title only in another script (TVDB with no English translation), the first Latin name a place gives takes its
  // place, Cinemeta's, then TMDB's; the native one is only Search Flow's proof.
  if (resolvedTitle && !inLatinLetters(resolvedTitle)) {
    const places: OtherName[] = [{ name: cinemetaTitle, from: cinemetaFrom }, { name: tmdb?.title ?? '', from: 'tmdb' }];
    const latin = places.find(n => n.name && inLatinLetters(n.name));
    console.log(`🔤 Main name "${named(resolvedTitle)}" is not in Latin letters: ${latin ? `"${named(latin.name)}" (${latin.from}) instead` : 'no place gives one'}`);
    tvdbNativeTitle = tvdbNativeTitle ?? resolvedTitle;
    resolvedTitle = latin?.name ?? null;
    resolvedFrom = latin?.from ?? resolvedFrom;
  }
  // Strip parenthetical year suffix from resolved title (e.g. "Show (2003)" → "Show")
  // TVDB/TMDB add these for disambiguation but release groups don't use them.
  // Same strip applies to the native-language title since the disambiguating
  // suffix carries through TVDB's translation regardless of locale.
  let titleYear: string | undefined;
  if (tvdbNativeTitle) {
    tvdbNativeTitle = tvdbNativeTitle.replace(/\s*\(\d{4}\)\s*$/, '');
  }
  if (resolvedTitle) {
    const yearMatch = resolvedTitle.match(/\s*\((\d{4})\)\s*$/);
    if (yearMatch) {
      titleYear = yearMatch[1];
      const originalTitle = resolvedTitle;
      resolvedTitle = resolvedTitle.replace(/\s*\(\d{4}\)\s*$/, '');
      const minYear = Math.min(parseInt(titleYear, 10), year ? parseInt(year, 10) : parseInt(titleYear, 10)) - 1;
      const maxYear = Math.max(parseInt(titleYear, 10), year ? parseInt(year, 10) : parseInt(titleYear, 10)) + 1;
      console.log(`📅 Stripped year suffix from resolved title: "${named(originalTitle)}" → "${named(resolvedTitle)}"${aboutTitle(` (titleYear: ${titleYear}, accepted range: ${minYear}–${maxYear})`)}`);
    }
  }
  // Detect stylized titles (digit-for-letter substitutions like 1→i, 3→e, 0→o)
  // Prefer Cinemeta for search since release groups use the natural spelling
  let title: string;
  if (resolvedTitle && cinemetaTitle && resolvedTitle !== cinemetaTitle && isStylizedTitle(resolvedTitle, cinemetaTitle)) {
    console.log(`🔤 Stylized title detected: "${named(resolvedTitle)}" → using Cinemeta "${named(cinemetaTitle)}" for search`);
    title = cinemetaTitle;
  } else {
    title = resolvedTitle || cinemetaTitle;
  }
  let additionalTitles: string[] | undefined;
  if (resolvedTitle && resolvedTitle !== title) {
    // Stylized case: resolved title was swapped out, keep it as fallback
    additionalTitles = [resolvedTitle];
  } else if (cinemetaTitle && cinemetaTitle !== title) {
    // Normal case: Cinemeta differs from resolved, keep it as fallback
    additionalTitles = [cinemetaTitle];
  }
  // When force-English replaced a non-English TVDB title, the native-language name is only Search Flow's proof, among
  // the known names below: a name in another script is never asked (names are searched in Latin letters only); one in
  // Latin letters may be asked among a foreign show's names below, when TMDB says the show is foreign and the name ranks
  // within the 3.
  if (resolvedTitle && resolvedTitle !== cinemetaTitle && title === resolvedTitle) {
    if (isAnime && additionalTitles?.length) {
      console.log(`🎯 Anime search titles: "${named(resolvedTitle)}" + "${named(cinemetaTitle)}"`);
    } else {
      console.log(`🎯 Using resolved title "${named(resolvedTitle)}" for search (Cinemeta: "${named(cinemetaTitle)}")`);
    }
  }

  // Release groups tag films with the year IMDB shows (the earliest public
  // release); TMDB/Cinemeta report the later theatrical year, so text searches
  // miss the scene releases. Prefer the premiere year when it is exactly one
  // year earlier (TMDB's release_dates, asked with its runtime).
  const premiereYear = tmdb?.premiereYear;
  if (type === 'movie' && year && premiereYear && parseInt(year, 10) - parseInt(premiereYear, 10) === 1) {
    console.log(`📅 Using premiere year${aboutTitle(` ${premiereYear}`)} from TMDB release_dates${aboutTitle(` (theatrical: ${year})`)}`);
    year = premiereYear;
  }

  // Detect remakes — check if another show shares the same title (for text search filtering). TVDB's search by the
  // name is asked once the name is known, within what is left of the lookup's one 2 s: a slow
  // search costs the list nothing past the limit, and its late answer is kept for the title's next
  // request, as every source's.
  // Empty/whitespace title can happen when both Cinemeta and TVDB fail to
  // resolve; without the trim guard, detectRemake('') hits TMDB with an empty
  // query and returns a 400.
  // Remake detection is always on (fixed).
  const hasRemake = (type === 'series' && title?.trim())
    ? await askSource('TVDB remakes', title.toLowerCase(), deadline, () => detectRemake(title), missed)
    : undefined;

  // Step 7: Substring-shortcut alias filter for the zero-result UTS fallback.
  // Keeps an alias only when it is a strict substring of the canonical title
  // and substantially shorter (< 70% length ratio). Excludes length-similar
  // variants and longer supplemental aliases that wouldn't help the search.
  let searchAliases: string[] | undefined;
  if (tvdbAliases?.length && title) {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const titleNorm = norm(title);
    if (titleNorm.length > 0) {
      const kept: string[] = [];
      for (const alias of tvdbAliases) {
        const aliasNorm = norm(alias);
        if (aliasNorm.length === 0) continue;
        if (!titleNorm.includes(aliasNorm)) continue;
        if (aliasNorm.length / titleNorm.length >= 0.7) continue;
        kept.push(alias);
      }
      if (kept.length > 0) {
        searchAliases = kept;
        console.log(`🎤 Substring alias(es) for "${named(title)}": [${kept.map(a => `"${named(a)}"`).join(', ')}]`);
      }
    }
  }

  // Search Flow's extra proof: every other name TVDB and TMDB give the title, beside the names searched by.
  const searched = new Set([title, ...(additionalTitles ?? []), ...(searchAliases ?? [])]);
  const known = [...(tvdbAliases ?? []), ...(type === 'movie' ? tmdb?.alternativeTitles ?? [] : [])];
  const knownNames: string[] = [...new Set([...known, ...(tvdbNativeTitle ? [tvdbNativeTitle] : [])])].filter(n => n && !searched.has(n));

  // Where each other name came from: the first place that gave it.
  const nameOrigins: Record<string, NameFrom> = {};
  const from = (name: string | null | undefined, origin: NameFrom) => {
    if (name && name !== title && !(name in nameOrigins)) nameOrigins[name] = origin;
  };
  from(resolvedTitle, resolvedFrom);
  from(cinemetaTitle, cinemetaFrom);
  from(tvdbNativeTitle, 'native');
  for (const alias of searchAliases ?? []) from(alias, 'tvdb');
  // The names not asked by too (Search Flow's proof): Search memory keeps a played release's name with its origin.
  for (const alias of tvdbAliases ?? []) from(alias, 'tvdb');
  if (type === 'movie') for (const alt of tmdb?.alternativeTitles ?? []) from(alt, 'tmdb');
  // Kept for a foreign title's names before its TMDB names took their place: they stay proof, from where they came.
  const firstOrigins = { ...nameOrigins };

  // An anime is asked by its top 3 other names, the rest only Search Flow's proof: every place's names, TVDB's
  // and TMDB's too. They take the place of the other names above (and of TVDB's native name and aliases, which an
  // anime's ranking holds or leaves out).
  if (isAnime && title) {
    const fribb = tvdbIdHint !== undefined ? lookupByTvdbId(tvdbIdHint) : lookupByImdbId(imdbId);
    const manami = (fribb?.mal_id ? getManamiByMalId(fribb.mal_id) : undefined) ?? (fribb?.kitsu_id ? getManamiByKitsuId(fribb.kitsu_id) : undefined);
    const kitsu = resolvedFrom === 'kitsu' && resolvedTitle ? [{ name: resolvedTitle, from: 'kitsu' as const }] : [];
    // AniList's season entry: its English name after the others', its romaji first (a later season's own name),
    // its synonyms only Search Flow's proof (AniList lists every language's, and short ones like "AoT 4"). The other
    // names in the facts' precedence: TVDB's aliases, TMDB's alternative titles, the anime names list's synonyms.
    const { asked, known } = rankOtherNames(title,
      [...englishNames(tvdbNames, tmdb, tvdbIdHint !== undefined ? '' : cinemetaTitle), ...(anilist?.english ? [{ name: anilist.english, from: 'anilist' as const }] : [])],
      [...(anilist?.romaji ? [{ name: anilist.romaji, from: 'anilist' as const }] : []), ...(manami?.title ? [{ name: manami.title, from: 'manami' as const }] : [])],
      [...kitsu, ...(tvdbNames?.aliases ?? []).map(name => ({ name, from: 'tvdb' as const })),
        ...(tmdb?.alternativeTitles ?? []).map(name => ({ name, from: 'tmdb' as const })),
        ...(manami?.synonyms ?? []).map(name => ({ name, from: 'manami' as const }))]);
    additionalTitles = asked.length > 0 ? asked.map(n => n.name) : undefined;
    searchAliases = undefined;
    rankedOrigins(nameOrigins, asked, known);
    const synonyms = (anilist?.synonyms ?? []).filter(isReleaseName);
    for (const name of synonyms) if (!(name in nameOrigins)) nameOrigins[name] = 'anilist';
    const proof = [...known.map(n => n.name), ...synonyms];
    knownNames.splice(0, knownNames.length, ...new Set(proof.filter(n => n !== title && !asked.some(a => a.name === n))));
    console.log(`🎌 Anime other names: ${asked.map(n => `"${named(n.name)}" (${n.from})`).join(', ') || 'none'}${known.length ? `; ${known.length} more for Search Flow's proof` : ''}`);
  }

  // A foreign title (TMDB's original language not English: a film or a show, TVDB's answer or none) is asked by TMDB's
  // original title and alternative titles from the start, and a show by TVDB's native name in Latin letters, within the
  // cap of 3 other names, the rest only Search Flow's proof. They take the place of the other names above, which become
  // proof too; but a show TVDB knows keeps them in the places of the 3 its foreign names leave free, in their
  // order: IMDb's name (Cinemeta's, when it differs from TVDB's) asked with the foreign names, TVDB's short names asked
  // as before. A film and a show TVDB gave no answer for keep none.
  let foreignAsked = false;
  if (!isAnime && title && tvdbIdHint === undefined && isForeign(tmdb?.original)) {
    const { asked, known } = rankForeignNames(title, tmdb!.original!.title, tmdb!.alternativeTitles ?? [], tvdbNativeTitle);
    if (asked.length > 0) {
      const before = [...(additionalTitles ?? []), ...(searchAliases ?? [])];
      const taken = new Set(asked.map(n => spelling(n.name)));
      const kept = tvdbNames ? before.filter(n => !taken.has(spelling(n))).slice(0, Math.max(0, ASKED_OTHER_NAMES - asked.length)) : [];
      foreignAsked = true;
      additionalTitles = [...asked.map(n => n.name), ...(additionalTitles ?? []).filter(n => kept.includes(n))];
      const short = (searchAliases ?? []).filter(n => kept.includes(n));
      searchAliases = short.length > 0 ? short : undefined;
      rankedOrigins(nameOrigins, asked, known);
      const proof = [...knownNames, ...before, ...known.map(n => n.name)].filter(n => n !== title && !kept.includes(n) && !additionalTitles!.includes(n));
      knownNames.splice(0, knownNames.length, ...new Set(proof));
      console.log(`🌐 Foreign other names: ${asked.map(n => `"${named(n.name)}" (${n.from})`).join(', ')}${kept.length ? `; kept ${kept.map(n => `"${named(n)}"`).join(', ')}` : ''}${proof.length ? `; ${new Set(proof).size} more for Search Flow's proof` : ''}`);
    }
  }

  // The other names in one ordered list, each with where it came from and how it is asked.
  const tagged = (names: string[] | undefined, ask: NameAsk) => (names ?? []).map(name => ({ name, from: nameOrigins[name] ?? firstOrigins[name], ask }));
  const otherNames: OtherNames = {
    list: [...tagged(additionalTitles, 'asked'), ...tagged(searchAliases, 'short'), ...tagged(knownNames, 'proof')],
    atOnce: isAnime || foreignAsked,
    ...(!title.trim() ? { nameless: 'no name' as const } : !inLatinLetters(title) ? { nameless: 'other script' as const }
      : tmdbNumberOf(imdbId) !== undefined && !year ? { nameless: 'no year' as const } : {}),
    ...(isAnime && type === 'series' && anilist?.romaji && anilistAt && anilistAt.before > 0 && isReleaseName(anilist.romaji)
      ? { anilistSeason: { name: anilist.romaji, episode: anilistAt.episode } } : {}),
  };
  return {
    title,
    cinemetaTitle,
    year,
    country,
    ...(originalLanguage ? { originalLanguage } : {}),
    genres,
    episodesInSeason,
    priorSeasonsEpisodeCount,
    absoluteEpisodeNumber,
    tvdbPriorSeasonsCount,
    otherNames,
    isAnime,
    runtime,
    ...(type !== 'series' && tmdb?.runtime ? { tmdbLength: tmdb.runtime } : {}),
    episodeName,
    hasRemake,
    titleYear,
    episodeAired,
    ids: knownIds(imdbId),
    ...lateFactsOf(missed),
  };
}

/**
 * The Title lookup of an anime the offline lists name but know no IMDb ID of: its name and year are theirs, and only
 * TVDB is asked, by the TVDB ID they give, for its episode details, within the same limit a source has. Its late
 * details are kept for the title's next request; a TVDB that fails or does not know the show leaves them out. Cinemeta's
 * episode counts cannot be had here, as it is asked by IMDb ID.
 */
export async function resolveNamedAnime(anime: { title: string; year?: string; tvdbId?: string; season?: number; episode?: number }): Promise<ResolvedTitleInfo> {
  const { title, year, season, episode } = anime;
  const deadline = Date.now() + LOOKUP_LIMIT_MS;
  const missed: Missed = { sources: new Set(), answers: [] };
  const tvdbId = anime.tvdbId ? parseInt(anime.tvdbId, 10) : NaN;
  const details = tvdbId > 0 && season !== undefined ? await askTvdbEpisodes(tvdbId, season, episode, deadline, missed) : undefined;
  return {
    title,
    cinemetaTitle: title,
    year,
    country: 'Japan',
    // Without it, "never a dub" would let every dub through
    originalLanguage: 'ja',
    genres: ['Animation'],
    isAnime: true,
    otherNames: noOtherNames(true),
    episodesInSeason: details?.count,
    runtime: details?.runtime,
    episodeName: details?.episodeName,
    episodeAired: details?.episodeAired,
    absoluteEpisodeNumber: details?.absoluteNumber,
    tvdbPriorSeasonsCount: details?.priorSeasonsCount,
    ids: {},
    ...lateFactsOf(missed),
  };
}

/** A lookup's `lateFacts`, when a source missed its limit. */
function lateFactsOf(missed: Missed): Pick<ResolvedTitleInfo, 'lateFacts'> {
  return missed.answers.length > 0 ? { lateFacts: Promise.all(missed.answers).then(got => got.some(Boolean)) } : {};
}
