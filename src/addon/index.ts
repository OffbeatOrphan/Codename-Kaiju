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
import { clearRegenerationGroups, addToRegenerationGroup, clearTimeoutEntries, headStart, listAsked, isPlayEntryActive, clearResolvedSessions, offerBackups, clearBackupAsks, type RegenerationCandidate } from '../play/index.js';
import { sessionKeyOf, type PlayContext } from '../play/playContext.js';
import { resolveTitle, resolveNamedAnime, LOOKUP_LIMIT_MS, type ResolvedTitleInfo } from './titleResolver.js';
import { within } from '../lookups/nameLookup.js';
import { kaijuSearch, backupFields, type BackupFields, type SearchContext } from './searchOrchestrator.js';
import { listRuleForTitle, titleFactsOf, type ListRule, type TitleFacts, type TitleRule } from './listRule.js';
import { waysOf } from './kaijuSearch.js';
import { buildStreams, neverPlaysEntry } from './streamBuilder.js';
import { showOf, rememberedWay } from '../play/searchMemory.js';
import { withRemembered } from '../anime/otherNames.js';
import { requestContext } from '../requestContext.js';
import { profileNameOf, searchScopeOf } from '../config/deviceProfiles.js';
import { parseAnimeId, resolveAnimeId } from '../anime/animeIdResolver.js';
import { isDatabaseLoaded, lookupByImdbId } from '../anime/animeDatabase.js';
import { animeNumbers } from '../anime/animeNumbering.js';
import { resolveTmdbExternalIds, resolveEpisodeRuntimeFromTmdb, tmdbFilmId } from '../idResolver.js';
import { named } from '../utils/appLog.js';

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
 * The backup indexers' ask of a saved search they were not needed for, by search cache key: one ask, shared by every
 * profile of the user (its answer, every indexer's Releases, replaces the saved search). A list from the cache that holds
 * no sure Source its profile keeps asks them, as a first search does when it finds nothing sure; so does a hunt whose
 * every sure Source failed (`offerBackups`). Gone once they answered.
 */
const backupAsks = new Map<string, () => Promise<Releases>>();

/** Releases as Kaiju Search answers them (`mergeReleases`): each with its Source on every indexer that has it. */
type Releases = any[];

/** A saved search: what Kaiju Search found and the title's facts; a hit runs the list's whole order
 *  again (`listRuleForTitle`), with the dead marks and the viewer's settings of its time. */
interface SavedSearch { found: Releases; facts: TitleFacts }

/** Forget every saved search (and what hangs on them); returns how many searches were saved. */
export function clearSearchCache(): number {
  const searches = cache.keys().length;
  cache.flushAll();
  pendingLate.clear();
  backupAsks.clear();
  clearRegenerationGroups();
  clearTimeoutEntries();
  clearResolvedSessions();
  clearBackupAsks();
  return searches;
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
    listAsked(requestManifestKey, sessionKeyOf(requestManifestKey, type, imdbId, season, episode));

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
    const offerLater = (ask: () => Promise<Releases>, { play, rule }: TitleRule, regenerationGroupId: string | undefined) =>
      offerBackups(play.sessionKey, () => ask().then(async found => {
        await rule.lookUp(found);
        const candidates = rule.candidates(found);
        if (regenerationGroupId) addToRegenerationGroup(regenerationGroupId, candidates, { backups: true });
        return candidates;
      }));

    // Check cache first (always on, a fixed time)
    {
      const cached = cache.get<SavedSearch>(cacheKey);
      if (cached) {
        console.log(`💾 Cache hit for ${type} ${imdbId}`);

        // The list's whole order again, with the current dead marks and settings, and streams built; its odd names'
        // answers are remembered, so the name lookup asks nothing again within the day
        const titleRule = ruleFor(cached.facts);
        // The saved search went out without the backups, but this profile keeps no sure Source of it: the backups
        // alone are asked now (the other indexers' answer stays as saved), and their answer is saved for every profile.
        let found = cached.found;
        const backups = backupAsks.get(cacheKey);
        if (backups && !titleRule.rule.holdsSure(found)) {
          console.log(`🛟 ${type} ${imdbId} from the cache holds no sure Source for this profile: asking the backup indexers`);
          found = await backups().catch(err => {
            console.warn(`⚠️ The backup indexers' answer for ${type} ${imdbId} failed: ${(err as Error).message}`);
            return cached.found;
          });
        }
        await titleRule.rule.lookUp(found);
        const { streams, regenerationCandidates, regenerationGroupId } = listFrom(found, titleRule);
        // Still not asked: this list's hunt asks them once every sure Source of it failed, as the first list's does.
        const backupsLeft = backupAsks.get(cacheKey);
        if (backupsLeft) offerLater(backupsLeft, titleRule, regenerationGroupId);

        // The cache holds only the fast indexer's answer while a slower one is still out: its Sources join this
        // list's Regeneration group and its Walk when they come.
        const late = pendingLate.get(cacheKey);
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
    // Save what Kaiju Search found with the title's facts (a hit runs the list's whole order again).
    const cacheList = (found: Releases, allAnswered: boolean) => {
      if (lateFactsIn) return;
      const skipEmptyCache = found.length === 0 && !allAnswered;
      if (!skipEmptyCache) {
        cache.set<SavedSearch>(cacheKey, { found, facts }, keepS);
      } else {
        console.log(`⏭️  Skipping cache write — 0 results for ${type} ${imdbId} (an indexer did not answer)`);
      }
    };

    // Kaiju Search: every indexer by ID and by name at once. The list goes out as soon as an indexer's answer
    // holds a sure Source the list keeps, and the backup indexers are asked only when the
    // others' answers hold none: both ask the list's rule; a slower indexer's Sources come later (`late`).
    const titleRule = ruleFor(facts);
    const { play, rule } = titleRule;
    const answer = await heard(() => kaijuSearch(searchCtx, rule));
    const length = episodeLength && await within(episodeLength, Math.max(0, LOOKUP_LIMIT_MS - (Date.now() - lengthAskedAt)), undefined);
    if (length) { facts.tmdbLength = length; play.length = length; }

    // === STEP 3: WHAT THE LIST KEEPS, BUILT (no health check) ===
    console.log('');
    console.log('═══ Results Processing ' + '═'.repeat(40));
    console.log(`📊 Found ${answer.indexer.length} Release(s) on the indexers`);
    // The name lookup: the list waits for its odd names' answers, the title's 2 s at most
    await rule.lookUp(answer.indexer);
    const { streams, regenerationCandidates, regenerationGroupId } = listFrom(answer.indexer, titleRule);
    cacheList(answer.indexer, answer.allAnswered);

    // The backups were not needed: a hunt of this showing whose every sure Source failed asks them then, once.
    // Their answer is every indexer's, kept for the title's next list request and joined to the list's Regeneration group.
    // A list from the cache on a profile that keeps no sure Source of it asks them too (backupAsks): either way once.
    backupAsks.delete(cacheKey);
    const askBackups = answer.askBackups;
    if (askBackups) {
      let asking: Promise<Releases> | undefined;
      const backupsOnce = () => asking ??= askBackups().then(whole => {
        cacheList(whole.indexer, whole.allAnswered);
        console.log(`🛟 Backup indexers' answer for ${type} ${imdbId}: ${whole.indexer.length} indexer Release(s), the list had ${answer.indexer.length}`);
        return whole.indexer;
      }).finally(() => { if (backupAsks.get(cacheKey) === backupsOnce) backupAsks.delete(cacheKey); });
      backupAsks.set(cacheKey, backupsOnce);
      offerLater(backupsOnce, titleRule, regenerationGroupId);
    }

    if (answer.late) {
      console.log(`⏩ The list for ${type} ${imdbId} goes out while a search is still out: ${answer.indexer.length} indexer Release(s) so far`);
      // Late Sources: every indexer's answer, kept for the next list request of this title (cached; until then
      // pendingLate, for a list served from the cache meanwhile), given to the running Walk and to the list's Regeneration
      // group (the list's entries keep their places).
      const pending: Promise<Releases | undefined> = answer.late.then(late => {
        cacheList(late.indexer, late.allAnswered);
        console.log(`⏩ Late answer for ${type} ${imdbId}: ${late.indexer.length} indexer Release(s), the list had ${answer.indexer.length}`);
        return late.indexer;
      }).catch(err => {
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
  // The backups were not needed: the showing's hunt asks them once every sure Source failed, as a Player's does.
  const askBackups = answer.askBackups;
  if (askBackups) offerBackups(play.sessionKey, () => askBackups().then(async whole => { await rule.lookUp(whole.indexer); return rule.candidates(whole.indexer); }));
  await rule.lookUp(answer.indexer); // the name lookup, as a Player's list
  const sources = rule.candidates(answer.indexer);
  return { title: titleInfo.title, year: titleInfo.year, sources, leftOut: sources.length === 0 ? rule.leftOut(answer.indexer) : 0, play };
}

export { manifest as addonManifest };
