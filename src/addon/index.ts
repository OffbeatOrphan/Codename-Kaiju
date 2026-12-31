/**
 * Stremio Addon — Main Entry Point
 *
 * Connects to Stremio and handles stream requests.
 *
 * What this does:
 *      manifest - Tells Stremio our addon capabilities
 *      streamsFor - Called when a player asks for streams (served by ./addonRouter.ts)
 *      Parses title ID and season/episode from the request
 *      Runs Kaiju Search across enabled Usenet indexers
 *      Filters and sorts results by quality and configured preferences
 *      Returns direct play URLs served through Codename: Kaiju and its Backend
 *      Caches search results to avoid hitting indexer API rate limits
 */

import { CODENAME_KAIJU_VERSION } from '../version.js';
import NodeCache from 'node-cache';
import { withStepRef, logStep, timeStepSync, logTitleLookup } from '../utils/stepTiming.js';
import { startProcessTrace } from '../utils/processTrace.js';
import { config } from '../config/index.js';
import { SEARCH_CACHE_TTL_SECONDS } from '../config/fixedValues.js';
import { FAILED_LOOKUP_S, onFailedLookup } from '../utils/failedLookups.js';
import { setRelist } from '../play/streamHandler.js';
import { clearRegenerationGroups, addToRegenerationGroup, headStart, listAsked, isPlayEntryActive, clearResolvedSessions, offerBackups, clearBackupAsks, type AskOffered, type RegenerationCandidate } from '../play/index.js';
import { sessionKeyOf, type PlayContext } from '../play/playContext.js';
import { resolveTitle, resolveNamedAnime, LOOKUP_LIMIT_MS, type ResolvedTitleInfo } from './titleResolver.js';
import { within } from '../lookups/nameLookup.js';
import { kaijuSearch, backupFields, type AskBackups, type BackupFields, type KaijuAnswer, type KaijuListAnswer, type SearchContext } from './searchOrchestrator.js';
import { listRuleForTitle, titleFactsOf, type ListRule, type TitleFacts, type TitleRule } from './listRule.js';
import { AskAgainLater } from './addonRouter.js';
import { cooldown } from '../indexers/cooldown.js';
import { waysOf } from './kaijuSearch.js';
import { buildStreams, neverPlaysEntry } from './streamBuilder.js';
import { showOf, rememberedWay } from '../play/searchMemory.js';
import { withRemembered } from '../anime/otherNames.js';
import { requestContext } from '../requestContext.js';
import { joinListSearch, listSearchBegins, newerListAsked } from './listsUnderWay.js';
import { profileNameOf, searchScopeOf } from '../config/deviceProfiles.js';
import { parseAnimeId, resolveAnimeId } from '../anime/animeIdResolver.js';
import { isDatabaseLoaded, lookupByImdbId } from '../anime/animeDatabase.js';
import { animeNumbers } from '../anime/animeNumbering.js';
import { resolveTmdbExternalIds, resolveEpisodeRuntimeFromTmdb, tmdbFilmId } from '../idResolver.js';
import { named } from '../utils/appLog.js';
import { clearKeptSearches, searchCacheHolds } from '../indexers/searchCache.js';

// Create cache for search results
// Use stdTTL: 0 (no expiry) and manage TTL per-entry via cache.set() so runtime changes take effect
const cache = new NodeCache({ stdTTL: 0 });

/**
 * A slower indexer's answer still out, by search cache key: the list cache holds the fast answer alone until
 * it comes, so a list served from the cache meanwhile takes the late Sources from here.
 * Resolves to every indexer's Releases (undefined when it failed); gone once it is cached.
 */
const pendingLate = new Map<string, Promise<Releases | undefined>>();

/**
 * The ask of the backup steps a saved search did not need, by search cache key: shared by every profile of the user (its
 * answer, every indexer's Releases, replaces the saved search, and the ask of what is still left replaces it). A list from
 * the cache that holds no sure Source its profile keeps asks them, as a first search does when it finds nothing sure; so
 * does a hunt whose every sure Source failed (`offerBackups`). Gone once every step has answered.
 */
const backupAsks = new Map<string, AskBackups>();

/** The backups' later ask as a showing's hunts use it: each answer as the list's rule keeps it. `took` gets it too. */
const offered = (ask: AskBackups, rule: ListRule, took: (candidates: RegenerationCandidate[]) => void = () => {}): AskOffered => async () => {
  const { indexer, askBackups } = await ask(rule);
  await rule.lookUp(indexer);
  const candidates = rule.candidates(indexer);
  took(candidates);
  return { candidates, ...(askBackups ? { next: offered(askBackups, rule, took) } : {}) };
};

/** Releases as Kaiju Search answers them (`mergeReleases`): each with its Source on every indexer that has it. */
type Releases = any[];

/** A saved search: what Kaiju Search found and the title's facts; a hit runs the list's whole order
 *  again (`listRuleForTitle`), with the dead marks and the viewer's settings of its time. */
interface SavedSearch { found: Releases; facts: TitleFacts }

/** What the search cache holds: the saved searches, one for each title asked for, and the indexers' kept answers. */
export const searchCacheCount = (): { titles: number; searches: number } =>
  ({ titles: cache.keys().length, searches: searchCacheHolds().answers });

/** Forget every saved search (and what hangs on them) and the indexers' kept answers. */
export function clearSearchCache(): void {
  cache.flushAll();
  clearKeptSearches();
  pendingLate.clear();
  backupAsks.clear();
  clearRegenerationGroups();
  clearResolvedSessions();
  clearBackupAsks();
}

// Define addon manifest - tells Stremio what we support
const manifest = {
  id: 'com.codenamekaiju.addon',
  version: CODENAME_KAIJU_VERSION,
  name: 'Codename: Kaiju',
  description: 'Your own Usenet streams: Codename: Kaiju searches your indexers, checks each release before it plays, and streams it with its own Yamata Reactor. "Pulse Hunt" plays the first release that is checked and ready.',
  logo: '/icon-512.png',
  resources: ['stream'],           // We only provide streams
  types: ['movie', 'series'],      // Support movies and TV shows
  catalogs: [],                    // No catalogs (don't show in discover)
  idPrefixes: ['tt', 'kitsu:', 'mal:', 'anilist:', 'anidb:', 'tvdb:', 'tmdb:'],
  behaviorHints: {
    configurable: true,            // We have a config UI
    configurationRequired: false,  // But it's optional
  },
};

/**
 * Build the search cache key, scoped by user (`searchScopeOf`): every Device profile of one user shares a title's search,
 * each filtering and sorting it by its own settings; two users never share one.
 */
export function buildSearchCacheKey(manifestKey: string, type: string, id: string, cfg: typeof config): string {
  const enabledIndexers = cfg.indexers.filter(i => i.enabled);
  const methodsFingerprint = enabledIndexers
    .map(i => `${i.name}:${waysOf(type === 'movie' ? 'movie' : 'tv', i.caps).join('+')}`)
    .join(',');
  return `${searchScopeOf(manifestKey)}:stream:${type}:${id}:${methodsFingerprint}`;
}

/** A show's TVDB id: the request's, the anime database's for an anime id, or the offline lists' for its IMDb id. */
const showTvdbIdOf = (imdbId: string, tvdbIdFromRequest: number | undefined, animeResolved: ReturnType<typeof resolveAnimeId>): number | undefined =>
  tvdbIdFromRequest ?? (animeResolved?.tvdbId ? parseInt(animeResolved.tvdbId, 10) : undefined) ?? lookupByImdbId(imdbId)?.tvdbId;

/**
 * Resolve title metadata and assemble the SearchContext used by all downstream
 * searchers (the indexers).
 *
 * Anime via Kitsu/MAL/AniList/AniDB without IMDB mappings is named by the offline
 * anime lists, with TVDB's episode details alone (`resolveNamedAnime`).
 */
async function resolveTitleAndBuildSearchCtx(args: {
  type: string;
  imdbId: string;
  season: number | undefined;
  episode: number | undefined;
  animeId: ReturnType<typeof parseAnimeId>;
  animeResolved: ReturnType<typeof resolveAnimeId>;
  tvdbIdFromRequest?: number;
  tmdbIdFromRequest?: number;
}): Promise<{ titleInfo: ResolvedTitleInfo; searchCtx: SearchContext }> {
  const { type, imdbId, season, episode, animeId, animeResolved, tvdbIdFromRequest, tmdbIdFromRequest } = args;

  let titleInfo: ResolvedTitleInfo;
  if (animeResolved && !animeResolved.imdbId && animeResolved.title) {
    titleInfo = await resolveNamedAnime({ ...animeResolved, title: animeResolved.title });
  } else {
    titleInfo = await resolveTitle(type, imdbId, season, episode, tvdbIdFromRequest);
    if (animeId) {
      titleInfo.isAnime = true;
      titleInfo.otherNames.atOnce = true; // an anime's other names are asked at once
    }
  }

  // An anime episode's numbers: counted straight through, and its own cour's (the Anime-Lists offsets of its
  // TVDB show).
  const showTvdbId = showTvdbIdOf(imdbId, tvdbIdFromRequest, animeResolved);
  const numbers = titleInfo.isAnime && type === 'series'
    ? animeNumbers({ season, episode, absoluteEpisodeNumber: titleInfo.absoluteEpisodeNumber, tvdbPriorSeasonsCount: titleInfo.tvdbPriorSeasonsCount, priorSeasonsEpisodeCount: titleInfo.priorSeasonsEpisodeCount, tvdbId: showTvdbId })
    : undefined;
  // A later season the Anime-Lists give no own entry for: AniList's season entry in its own numbering.
  const anilistSeason = titleInfo.otherNames.anilistSeason;
  if (numbers && !numbers.own && anilistSeason) numbers.own = { ...anilistSeason, from: 'anilist' };

  // Search memory: the way that found the show's last played Source, its name among the names asked.
  const show = type === 'series' ? showOf(imdbId, showTvdbId) : undefined;
  const way = rememberedWay(show);

  const searchCtx: SearchContext = {
    type, imdbId,
    title: titleInfo.title,
    year: titleInfo.year,
    country: titleInfo.country,
    season, episode,
    episodesInSeason: titleInfo.episodesInSeason,
    priorSeasonsEpisodeCount: titleInfo.priorSeasonsEpisodeCount,
    absoluteEpisodeNumber: titleInfo.absoluteEpisodeNumber,
    tvdbPriorSeasonsCount: titleInfo.tvdbPriorSeasonsCount,
    otherNames: withRemembered(titleInfo.otherNames, titleInfo.title, way),
    isAnime: titleInfo.isAnime,
    titleYear: titleInfo.titleYear,
    episodeAired: titleInfo.episodeAired,
    animeResolvedIds: animeResolved ?? undefined,
    tvdbIdFromRequest, tmdbIdFromRequest,
    titleIds: titleInfo.ids,
    ...(numbers && (numbers.absolute !== undefined || numbers.own) ? { animeNumbers: numbers } : {}),
    ...(show && way ? { remembered: { show, way } } : {}),
  };

  return { titleInfo, searchCtx };
}

/** What the list's `list` step line says of the list: cached or searched, how many Streams, the
 *  indexers it went out without, and whether Kaiju Search asked the backup indexers and why. */
type ListLine = { cache?: 'hit' | 'miss'; streams?: number; not_waited_for?: string[] } & Partial<BackupFields>;

const VALID_ID: Record<'movie' | 'series', RegExp> = {
  movie: /^(?:tt\d{1,15}|(?:tmdb|tvdb):[1-9]\d{0,14}|(?:kitsu|mal|anilist|anidb):[1-9]\d{0,14}(?::\d{1,5}){0,2})$/,
  series: /^(?:tt\d{1,15}|(?:tmdb|tvdb|kitsu|mal|anilist|anidb):[1-9]\d{0,14})(?::\d{1,5}){0,2}$/,
};

/** Whether `(type, id)` is a whole, exact title id a player may ask for: at most 15 digits for the title number and 5 for a season or episode. */
const isValidTitleId = (type: string, id: string): boolean =>
  (type === 'movie' || type === 'series') && VALID_ID[type].test(id);

/** A title's stream list, as a Player asks for it (`type` movie or series, `id` decoded: `tt1:1:2`). */
export const streamsFor = (type: string, id: string): Promise<{ streams: unknown[] }> =>
  !isValidTitleId(type, id) ? Promise.resolve({ streams: [] }) : withStepRef(id, async () => {
    // The list's own step line: the whole request with a trace of the process meanwhile, written after the
    // answer is handed back (one turn later, so the trace counts the list's last collection and never delays the
    // answer). `cache` says whether the search was cached.
    const t0 = performance.now();
    const endTrace = startProcessTrace();
    const listLine: ListLine = {};
    const { streams } = await streamList(type, id, listLine);
    const ms = performance.now() - t0;
    setImmediate(() => logStep({ step: 'list', ms, ...listLine, ...endTrace() }));
    return { streams };
  });

// A Play entry pressed after its list's Regeneration group expired: the list of its title is searched again, as a
// player's list request (its Ambush begins the Walk the press waits on), in the press's own manifest key.
setRelist(async sessionKey => {
  const parts = sessionKey.split(':');
  if (parts.length < 5) return undefined;
  const [manifestKey, type] = parts;
  const [season, episode] = parts.slice(-2);
  const imdbId = parts.slice(2, -2).join(':');
  const id = season !== '' && episode !== '' ? `${imdbId}:${season}:${episode}` : imdbId;
  // Only IDs a list request carries as they are (an anime's own ID was resolved to another before it was kept)
  if (!/^(tt|tvdb:|tmdb:)/.test(imdbId) || !isValidTitleId(type, id)) return undefined;
  const store = requestContext.getStore();
  const listLine: ListLine = {};
  const t0 = performance.now();
  const { regenerationGroupId } = await requestContext.run({ baseUrl: store?.baseUrl ?? '', pathPrefix: store?.pathPrefix ?? '', manifestKey },
    () => withStepRef(id, () => streamList(type, id, listLine)));
  logStep({ step: 'list', ms: performance.now() - t0, ...listLine, again: 'play_entry' });
  return regenerationGroupId;
});

async function streamList(type: string, id: string, listLine: ListLine): Promise<{ streams: any[]; regenerationGroupId?: string }> {
  let underWay: ReturnType<typeof listSearchBegins> | undefined; // this list's search, ended below when the list fails
  try {
    // Parse the ID: check for anime ID prefixes first, then tvdb:, then IMDB
    const animeId = parseAnimeId(id);
    let imdbId: string;
    let season: number | undefined;
    let episode: number | undefined;
    let animeResolved: ReturnType<typeof resolveAnimeId> = null;
    let tvdbIdFromRequest: number | undefined;
    let tmdbIdFromRequest: number | undefined;

    if (animeId) {
      // Anime ID (kitsu:, mal:, anilist:, anidb:)
      if (!isDatabaseLoaded()) {
        console.warn(`⚠️  Anime ID ${id} received but anime databases not loaded — returning empty`);
        return { streams: [] };
      }
      animeResolved = resolveAnimeId(animeId);
      if (!animeResolved || (!animeResolved.imdbId && !animeResolved.title)) {
        console.warn(`⚠️  Could not resolve anime ID ${id} — no mapping found`);
        return { streams: [] };
      }
      imdbId = animeResolved.imdbId || `${animeId.prefix}:${animeId.id}`;
      season = animeResolved.season;
      episode = animeResolved.episode;
    } else if (id.startsWith('tvdb:')) {
      // Direct TVDB ID: tvdb:NNN or tvdb:NNN:S:E (movies and series)
      const parts = id.split(':');
      const numericTvdb = parseInt(parts[1] ?? '', 10);
      if (!Number.isFinite(numericTvdb) || numericTvdb <= 0) {
        console.warn(`⚠️  Malformed tvdb ID: ${id}`);
        return { streams: [] };
      }
      if (!config.searchConfig?.tvdbApiKey) {
        console.warn(`⚠️  tvdb: prefix received but TVDB API key not configured, returning empty`);
        return { streams: [] };
      }
      tvdbIdFromRequest = numericTvdb;
      // Use !== undefined so '0' (TVDB specials season) survives the truthy check.
      season  = parts[2] !== undefined && parts[2] !== '' ? parseInt(parts[2], 10) : undefined;
      episode = parts[3] !== undefined && parts[3] !== '' ? parseInt(parts[3], 10) : undefined;
      // Synthetic content-id for cache/bypass/log key strings. Never passed to
      // IMDB-keyed external APIs; the title resolver branches on tvdbIdHint and
      // skips Cinemeta/TMDB on this path.
      imdbId = `tvdb:${numericTvdb}`;
    } else if (id.startsWith('tmdb:')) {
      // Direct TMDB id: tmdb:NNN[:S:E] (emitted by catalog addons that key on
      // tmdb ids). Titles resolve better through the imdb pipeline, so look up
      // the record's external ids once and delegate: imdb when present (movies
      // + most series), else tvdb for series. The tmdb id itself is kept for the
      // indexers that search by it. A movie TMDB answers has no imdb id is
      // searched by its tmdb id, names and year. A series with neither is not
      // searched: its releases name no year, so nothing would tell it from
      // another show of its name.
      const parts = id.split(':');
      const numericTmdb = parseInt(parts[1] ?? '', 10);
      if (!Number.isFinite(numericTmdb) || numericTmdb <= 0) {
        console.warn(`⚠️  Malformed tmdb ID: ${id}`);
        return { streams: [] };
      }
      if (!config.searchConfig?.tmdbApiKey) {
        console.warn(`⚠️  tmdb: prefix received but TMDB API key not configured, returning empty`);
        return { streams: [] };
      }
      tmdbIdFromRequest = numericTmdb;
      // Use !== undefined so '0' (specials season) survives the truthy check.
      season  = parts[2] !== undefined && parts[2] !== '' ? parseInt(parts[2], 10) : undefined;
      episode = parts[3] !== undefined && parts[3] !== '' ? parseInt(parts[3], 10) : undefined;
      const ext = await resolveTmdbExternalIds(numericTmdb, type === 'series' ? 'series' : 'movie');
      if (ext?.imdbId) {
        imdbId = ext.imdbId;
        console.log(`🆔 tmdb:${numericTmdb} → imdb ${imdbId}, using IMDB pipeline`);
      } else if (type === 'series' && ext?.tvdbId) {
        tvdbIdFromRequest = ext.tvdbId;
        imdbId = `tvdb:${ext.tvdbId}`;
        console.log(`🆔 tmdb:${numericTmdb} → tvdb ${ext.tvdbId}, using TVDB pipeline`);
      } else if (type === 'movie' && ext) {
        imdbId = tmdbFilmId(numericTmdb);
        console.log(`🆔 tmdb:${numericTmdb}: TMDB knows no imdb id of it, searching by its tmdb id, names and year`);
      } else {
        console.warn(`⚠️  tmdb:${numericTmdb}: no imdb/tvdb mapping resolved, returning empty`);
        return { streams: [] };
      }
    } else {
      // Standard IMDB ID: tt1234567 or tt1234567:1:1
      const parts = id.split(':');
      imdbId = parts[0];
      season = parts[1] ? parseInt(parts[1], 10) : undefined;
      episode = parts[2] ? parseInt(parts[2], 10) : undefined;
    }

    // The search cache key: the user's, shared by its Device profiles.
    const requestManifestKey = requestContext.getStore()?.manifestKey || '';
    const cacheKey = buildSearchCacheKey(requestManifestKey, type, id, config);

    // The Play entry's session for this title. Another title's unfinished Walk on this Device profile ends here,
    // before this list's search.
    // A search of an older list goes on for whoever else waits for it, and otherwise leaves the indexers' lines.
    const listKey = sessionKeyOf(requestManifestKey, type, imdbId, season, episode);
    listAsked(requestManifestKey, listKey);
    newerListAsked(requestManifestKey, listKey);

    // === SHARED: the Ambush: the Play entry's check and prepare begin when the list is asked for ===
    // On-tile-selection turns it off: the Play entry's Walk waits for its press (the lobby in streamHandler.ts).
    const headStartOn = () => isPlayEntryActive() && !!config.play && config.play.whenToResolve !== 'on-tile-selection';
    // `more`: the whole list's candidates, when a slower search is still out; `looks`: those that had come
    // at each look just after the list.
    const startHeadStart = (regenerationCandidates: any[] | undefined, play: PlayContext, more?: Promise<RegenerationCandidate[]>, looks?: Promise<RegenerationCandidate[]>[]) => {
      // Ambush: the list goes out now; the Play entry's check and prepare begin in the background.
      if (headStartOn()) timeStepSync({ step: 'head_start' }, () => headStart(play, regenerationCandidates ?? [], config.play!, more, looks));
    };

    // === SHARED: what the list keeps (one rule, `listRuleForTitle`), and the list built from it ===
    // The list's rule for this title, with its play context: made here, stored with the list's Regeneration
    // group, read by every play of it.
    const ruleFor = (facts: TitleFacts): TitleRule => listRuleForTitle({
      manifestKey: requestManifestKey, type, imdbId, season, episode,
      show: type === 'series' ? showOf(imdbId, showTvdbIdOf(imdbId, tvdbIdFromRequest, animeResolved)) : undefined,
    }, facts);
    // A list's late Sources: the whole answer's candidates, given to the list's Regeneration group (its entries keep
    // their places) and returned for the running Walk. The list's own candidates when the answer failed.
    const lateCandidates = (late: Promise<Releases | undefined>, rule: ListRule,
      regenerationGroupId: string | undefined, regenerationCandidates: RegenerationCandidate[] | undefined): Promise<RegenerationCandidate[]> =>
      late.then(async found => {
        if (!found) return regenerationCandidates ?? [];
        await rule.lookUp(found); // the late Sources' odd names
        const candidates = rule.candidates(found);
        if (regenerationGroupId) addToRegenerationGroup(regenerationGroupId, candidates);
        return candidates;
      });

    // The list's Streams of what Kaiju Search found: what the list keeps (its step lines and logs), built.
    // No health check here: the list goes out at once, unchecked; each Source is checked when it is about to be
    // played (Play-time check).
    const listFrom = (found: Releases, { facts, play, rule }: TitleRule) => {
      const allResults = rule.keeps(found, { logged: true });
      // Build streams (and the list's Regeneration group, written once)
      const { streams, regenerationCandidates, regenerationGroupId } = timeStepSync({ step: 'list_build' }, () => buildStreams({
        allResults,
        play,
        now: Date.now(),
        runtime: facts.runtime,
      }), out => ({ streams: out.streams.length }));
      const leftOut = allResults.length === 0 ? rule.leftOut(found) : 0;
      if (leftOut > 0) {
        console.log(`🎯 Everything found for ${type} ${imdbId} is left out: the Biome's answers say never to play any of the ${leftOut}`);
        streams.push(neverPlaysEntry(leftOut, profileNameOf(requestManifestKey)));
      }
      return { streams, regenerationCandidates, regenerationGroupId };
    };

    // The backups' later ask, offered to a list's hunts: their answer as this list's rule keeps it, joined to its
    // Regeneration group.
    const offerLater = (ask: AskBackups, { play, rule }: TitleRule, regenerationGroupId: string | undefined) =>
      offerBackups(play.sessionKey, offered(ask, rule, candidates => {
        if (regenerationGroupId) addToRegenerationGroup(regenerationGroupId, candidates, { backups: true });
      }));

    // Check cache first (always on, a fixed time)
    {
      const cached = cache.get<SavedSearch>(cacheKey);
      // While the Survey is on a saved list serves only with a sure Source, so its backups are never asked here.
      if (cached && (!config.survey || ruleFor(cached.facts).rule.holdsSure(cached.found))) {
        console.log(`💾 Cache hit for ${type} ${imdbId}`);

        // The list's whole order again, with the current dead marks and settings, and streams built; its odd names'
        // answers are remembered, so the name lookup asks nothing again within the day
        const titleRule = ruleFor(cached.facts);
        // The saved search went out without some backups, but this profile keeps no sure Source of it: they alone are asked
        // now, step by step (the other indexers' answer stays as saved), and their answer is saved for every profile.
        // Another profile may have asked them for a Source of its own, so what they brought is looked at again.
        let found = cached.found, ask = backupAsks.get(cacheKey);
        while (ask && !titleRule.rule.holdsSure(found)) {
          console.log(`🛟 ${type} ${imdbId} from the cache holds no sure Source for this profile: asking the backup indexers`);
          const whole: KaijuAnswer | undefined = await ask(titleRule.rule).catch(err => {
            console.warn(`⚠️ The backup indexers' answer for ${type} ${imdbId} failed: ${(err as Error).message}`);
            return undefined;
          });
          if (whole) found = whole.indexer;
          ask = whole?.askBackups;
        }
        await titleRule.rule.lookUp(found);
        const { streams, regenerationCandidates, regenerationGroupId } = listFrom(found, titleRule);
        // Those still not asked: this list's hunt asks them once every sure Source of it failed, as the first list's does. One
        // that did not answer just now is asked again by the next list.
        if (ask) offerLater(ask, titleRule, regenerationGroupId);

        // The cache holds only the fast indexer's answer while a slower one is still out: its Sources join this
        // list's Regeneration group and its Walk when they come.
        const late = pendingLate.get(cacheKey);
        joinListSearch(cacheKey, listKey);
        startHeadStart(regenerationCandidates, titleRule.play, late && lateCandidates(late, titleRule.rule, regenerationGroupId, regenerationCandidates));
        Object.assign(listLine, { cache: 'hit', streams: streams.length });
        return { streams, regenerationGroupId };
      }
    }

    {
      const searchHeader = `🔍 Searching for ${type} ${imdbId}${season !== undefined ? ` S${season}E${episode}` : ''}`;
      console.log('');
      console.log('');
      console.log('╔' + '═'.repeat(70));
      console.log(`║  ${named(searchHeader)}`);
      console.log('╚' + '═'.repeat(70));
      console.log('');
    }
    console.log('═══ Title Resolution ' + '═'.repeat(42));

    // === STEP 1: TITLE RESOLUTION + STEP 2 SEARCH CONTEXT ===
    // A list made while a lookup failed is saved for a minute only: the title is searched again soon after the place
    // works again. One that fails only after the list was saved leaves it a minute from then.
    let keepS = SEARCH_CACHE_TTL_SECONDS;
    const heard = <T>(lookUp: () => T): T => onFailedLookup(() => {
      if (keepS === FAILED_LOOKUP_S) return;
      keepS = FAILED_LOOKUP_S;
      cache.ttl(cacheKey, keepS);
      console.log(`⏱️  Title lookup: a request failed for ${type} ${id}; its list is saved for ${keepS} s`);
    }, lookUp);
    const { stop, over: searchOver } = underWay = listSearchBegins(cacheKey, listKey);
    const lookupAt = Date.now();
    const { titleInfo, searchCtx } = await heard(() => resolveTitleAndBuildSearchCtx({
      type, imdbId, season, episode, animeId, animeResolved, tvdbIdFromRequest, tmdbIdFromRequest,
    }));
    logTitleLookup(Date.now() - lookupAt);

    const facts = titleFactsOf(titleInfo, searchCtx);
    // An episode's own length on TMDB: asked now, while the search runs, and read once it has answered, waiting
    // at most the title lookup's 2 s from now (the search nearly always takes longer). None: no length check.
    const lengthAskedAt = Date.now();
    const episodeLength = type === 'series' && season !== undefined && episode !== undefined
      ? heard(() => resolveEpisodeRuntimeFromTmdb(imdbId, season, episode)).catch(() => undefined) : undefined;
    // A source of the title lookup that missed its limit is kept for the title's next request, a replay of this
    // episode too: once its facts are in, this list, asked without them, leaves the cache and is not
    // cached again (an empty one would stay 2.5 h).
    let lateFactsIn = false;
    void titleInfo.lateFacts?.then(got => {
      if (!got) return;
      lateFactsIn = true;
      cache.del(cacheKey);
      console.log(`⏱️  Title lookup: a late answer came for ${type} ${id}; its list is searched again when asked`);
    });
    // Save what Kaiju Search found with the title's facts (a hit runs the list's whole order again). A list that misses an
    // indexer (it failed, or rests), or one whose search was never sent, is not saved: the next request searches again, and
    // finds that indexer's Sources once it is back. A backup is missed only when it was asked, as no sure Source was there.
    // One that goes out while a search is still out is saved until the whole answer says which it is.
    const cacheList = (found: Releases, { allAnswered, othersAnswered, unasked, late, backup }: Pick<KaijuListAnswer, 'allAnswered' | 'othersAnswered' | 'unasked' | 'late' | 'backup'>) => {
      if (lateFactsIn) return;
      const missesNone = backup?.backup === 'asked' ? allAnswered : othersAnswered;
      if (!unasked && (found.length > 0 ? late || missesNone : allAnswered)) {
        cache.set<SavedSearch>(cacheKey, { found, facts }, keepS);
      } else {
        cache.del(cacheKey);
        console.log(`⏭️  The list for ${type} ${imdbId} is not saved: ${unasked ? "a search was not sent, as it waited in an indexer's line" : 'an indexer did not answer'}`);
      }
    };

    // Kaiju Search: every indexer by ID and by name at once. The list goes out as soon as an indexer's answer
    // holds a sure Source the list keeps, and the backup indexers are asked only when the
    // others' answers hold none: both ask the list's rule; a slower indexer's Sources come later (`late`).
    const titleRule = ruleFor(facts);
    const { play, rule } = titleRule;
    // The Survey: the ordinary search, one indexer after another, nothing saved as the title's list, no Ambush.
    // Without a sure Source it is the list of a title nothing plays of, or, when an indexer could not be asked, 503.
    if (config.survey) {
      const first = await heard(() => kaijuSearch(searchCtx, rule, stop));
      if (first.late) void first.late.then(searchOver, searchOver); else searchOver();
      underWay = undefined;
      await rule.lookUp(first.indexer);
      const sure = rule.holdsSure(first.indexer);
      if (!sure && (!first.allAnswered || first.unasked)) throw new AskAgainLater(surveyRetryAfterS());
      const list = sure || rule.keeps(first.indexer).length === 0 ? listFrom(first.indexer, titleRule) : { streams: [] };
      Object.assign(listLine, { cache: 'miss', streams: list.streams.length });
      return list;
    }
    const answer = await heard(() => kaijuSearch(searchCtx, rule, stop));
    if (answer.late) void answer.late.then(searchOver, searchOver); else searchOver();
    underWay = undefined;
    const length = episodeLength && await within(episodeLength, Math.max(0, LOOKUP_LIMIT_MS - (Date.now() - lengthAskedAt)), undefined);
    if (length) { facts.tmdbLength = length; play.length = length; }

    // === STEP 3: WHAT THE LIST KEEPS, BUILT (no health check) ===
    console.log('');
    console.log('═══ Results Processing ' + '═'.repeat(40));
    console.log(`📊 Found ${answer.indexer.length} Release(s) on the indexers`);
    // The name lookup: the list waits for its odd names' answers, the title's 2 s at most
    await rule.lookUp(answer.indexer);
    const { streams, regenerationCandidates, regenerationGroupId } = listFrom(answer.indexer, titleRule);
    cacheList(answer.indexer, answer);

    // A backup step was not needed: a hunt of this showing whose every sure Source failed asks it then, once.
    // Its answer is every indexer's, kept for the title's next list request and joined to the list's Regeneration group.
    // A list from the cache on a profile that keeps no sure Source of it asks it too (backupAsks): either way once, but
    // when an indexer of it did not answer. The saved list stays as it was then, and the next list that needs it asks again.
    backupAsks.delete(cacheKey);
    const askedOnce = (ask: AskBackups): AskBackups => {
      let asking: Promise<KaijuAnswer> | undefined;
      const over = (next?: AskBackups) => {
        if (backupAsks.get(cacheKey) !== once) return;
        if (next) backupAsks.set(cacheKey, next); else backupAsks.delete(cacheKey);
      };
      const once: AskBackups = by => asking ??= ask(by).then(whole => {
        const next = whole.askBackups && askedOnce(whole.askBackups);
        if (whole.allAnswered && !whole.unasked) {
          cacheList(whole.indexer, whole);
          over(next);
        } else {
          asking = undefined;
          console.log(`⏭️  The backup indexers' answer for ${type} ${imdbId} is not saved: not every indexer answered`);
        }
        console.log(`🛟 Backup indexers' answer for ${type} ${imdbId}: ${whole.indexer.length} indexer Release(s), the list had ${answer.indexer.length}`);
        return { ...whole, askBackups: next };
      }, err => { over(); throw err; });
      return once;
    };
    if (answer.askBackups) {
      const ask = askedOnce(answer.askBackups);
      backupAsks.set(cacheKey, ask);
      offerLater(ask, titleRule, regenerationGroupId);
    }

    if (answer.late) {
      console.log(`⏩ The list for ${type} ${imdbId} goes out while a search is still out: ${answer.indexer.length} indexer Release(s) so far`);
      // Late Sources: every indexer's answer, kept for the next list request of this title (cached; until then
      // pendingLate, for a list served from the cache meanwhile), given to the running Walk and to the list's Regeneration
      // group (the list's entries keep their places).
      const pending: Promise<Releases | undefined> = answer.late.then(late => {
        cacheList(late.indexer, late);
        console.log(`⏩ Late answer for ${type} ${imdbId}: ${late.indexer.length} indexer Release(s), the list had ${answer.indexer.length}`);
        return late.indexer;
      }).catch(err => {
        cache.del(cacheKey); // what was saved of it misses an answer
        console.error('❌ Late indexer answer failed:', err);
        return undefined;
      }).finally(() => { if (pendingLate.get(cacheKey) === pending) pendingLate.delete(cacheKey); });
      pendingLate.set(cacheKey, pending);
      startHeadStart(regenerationCandidates, play, lateCandidates(pending, rule, regenerationGroupId, regenerationCandidates),
        answer.looks?.map(look => lateCandidates(look, rule, regenerationGroupId, regenerationCandidates)));
    } else {
      startHeadStart(regenerationCandidates, play);
    }

    // The indexers the list went out without, by name: none when it waited for every one. Whether the backup
    // indexers were asked, and why: none said when no indexer is a backup, or every one is.
    const backup = answer.backup;
    Object.assign(listLine, {
      cache: 'miss', streams: streams.length, ...(answer.notWaitedFor ? { not_waited_for: answer.notWaitedFor } : {}),
      ...(backup ? backupFields(backup) : {}),
    });
    return { streams, regenerationGroupId };
  } catch (error) {
    underWay?.over();
    if (config.survey) {
      if (!(error instanceof AskAgainLater)) console.error('❌ Survey list error:', error);
      throw error instanceof AskAgainLater ? error : new AskAgainLater();
    }
    console.error('❌ Stream handler error:', error);
    return { streams: [] };
  }
}

/**
 * A title's Sources as its list ranks them, top first (setup's Poke the Beast): the list's own search and the list's
 * rule (listRule.ts), waiting for every indexer, and the play context a showing of them hunts in, whose list it is
 * (`manifestKey`). `leftOut`: with no Source in it, how many the Biome's answers say never to play. It builds no list, keeps
 * nothing in the search cache and starts no Ambush: the caller's hunt follows, offered the backups' later ask.
 */
export async function findSources(type: 'movie' | 'series', imdbId: string, manifestKey: string): Promise<{ title?: string; year?: string; sources: RegenerationCandidate[]; leftOut: number; play: PlayContext }> {
  const { titleInfo, searchCtx } = await resolveTitleAndBuildSearchCtx({
    type, imdbId, season: undefined, episode: undefined, animeId: null, animeResolved: null,
  });
  const { rule, play } = listRuleForTitle({ manifestKey, type, imdbId }, titleFactsOf(titleInfo, searchCtx));
  const first = await kaijuSearch(searchCtx, rule);
  const answer = first.late ? await first.late : first;
  // The backups not needed: the showing's hunt asks them once every sure Source failed, as a Player's does.
  if (answer.askBackups) offerBackups(play.sessionKey, offered(answer.askBackups, rule));
  await rule.lookUp(answer.indexer); // the name lookup, as a Player's list
  const sources = rule.candidates(answer.indexer);
  return { title: titleInfo.title, year: titleInfo.year, sources, leftOut: sources.length === 0 ? rule.leftOut(answer.indexer) : 0, play };
}

/** Soonest seconds until an enabled indexer resting on searches may be asked again, when known. */
function surveyRetryAfterS(): number | undefined {
  const now = Date.now();
  const waits = config.indexers.filter(i => i.enabled).flatMap(i => {
    const until = cooldown.searchRestUntil(i.name);
    return until ? [Math.max(1, Math.ceil((until - now) / 1000))] : [];
  });
  return waits.length ? Math.min(...waits) : undefined;
}

export { manifest as addonManifest };
