/**
 * UsenetSearcher class — wraps a single Newznab indexer.
 *
 * Provides generic search, movie search (IMDB/TMDB/TVDB/text), and
 * TV show search (IMDB/TMDB/TVDB/text) with pagination,
 * routing, season-pack detection, and text-match filtering.
 */

import { nameKeeps, withSearchIndexer, mainName, yearlessFilmKeeps, episodesInRun } from './searchFlow.js';
import { UsenetIndexer, NZBSearchResult, DEFAULT_INDEXER_TIMEOUT_SECONDS } from '../types.js';
import { config } from '../config/index.js';
import { SEARCH_SWITCHES } from '../config/searchSwitches.js';
import { indexerLimitWords } from '../indexerFetch.js';
import { finalUrlOf, IndexerNotAskedError } from '../indexers/door.js';
import { cleanIndexerWords } from '../indexers/reply.js';
import { NoTurnError } from '../indexers/line.js';
import { runSearches, StillOut, type InLine, type ListSearch } from '../indexers/listSearch.js';
import { askSearchPage } from '../indexers/searchPage.js';
import { NewznabErrorReply } from './newznabClient.js';
import { stripDiacritics, tagSeasonPack, normalizeTitle, extractTitleFromRelease, buildSeriesPackPaginationMaxPages, buildSeasonPackPaginationMaxPages, extractSeasonTokens } from './titleMatching.js';
import { slog, withSubBuffer } from './searchLogger.js';
import { logStep } from '../utils/stepTiming.js';
import { inLatinLetters } from '../anime/otherNames.js';
import { noteApiLimits } from '../indexers/usage.js';
import { named } from '../utils/appLog.js';

/** The categories of a film's last search: Movies, and TV > Anime, where anime groups post films too. */
export const YEARLESS_FILM_CATEGORIES = '2000,5070';

/** A failed request in words: the indexer's error reply, its HTTP answer, or why it couldn't be reached. */
function failureWords(error: any): string {
  if (error instanceof NewznabErrorReply) return error.message;
  const limit = indexerLimitWords(error);
  if (limit) return limit;
  const r = error?.response;
  if (r?.status) {
    const statusText = typeof r.statusText === 'string' ? cleanIndexerWords(r.statusText, { maxChars: 80, unescape: false }) : '';
    return `the indexer answered ${r.status}${statusText ? ` ${statusText}` : ''}`;
  }
  return error?.code ? `couldn't reach the indexer (${error.code})` : cleanIndexerWords(String(error?.message ?? ''), { maxChars: 200, unescape: false }) || 'the request failed';
}

/**
 * What a season's search (`Show S04`) keeps of the releases that fit the show: the packs of the season, and the files of
 * several episodes that hold the asked one (`S04E28E29E30` for S04E29), which no episode's search finds. Such a file is
 * no season pack, and its size per episode is its share of its own episodes, not of the season's.
 */
function keptFromSeasonSearch(fits: NZBSearchResult[], season: number, episode: number, episodesInSeason: number | undefined): NZBSearchResult[] {
  const runs = fits.flatMap(r => {
    const episodes = episodesInRun(r.title, season, episode);
    return episodes ? [{ ...r, estimatedEpisodeSize: Math.round(r.size / episodes) }] : [];
  });
  return [...tagSeasonPack(fits, season, episodesInSeason), ...runs];
}

export class UsenetSearcher {
  public timedOut = false;
  /** A request of this search got no answer: it timed out or failed (Search memory). */
  private unanswered = false;
  /** Requests whose reply was read (`sent`: this search's own), pages taken from the search cache, and why the first
   *  failed request failed. */
  private answered = 0;
  private sent = 0;
  private kept = 0;
  private firstFailure: string | undefined;
  /** A request was sent and got no answer in its time, and one was never sent (no turn in time, or its list stopped). */
  private silent = false;
  private unsent = false;
  /** Its searches still out. */
  private readonly out = new StillOut();
  /** Why the first request the indexer was not asked (it rests, or refused the key) was held back. */
  private heldBack: string | undefined;

  /** `list`: the list its requests are for; without one they are a settings page's. `step`: the searches still out of the
   *  indexers it is asked beside. */
  constructor(private indexer: UsenetIndexer, private list?: ListSearch, private step = new StillOut()) {}

  /** A request of this search got no answer (Search memory's miss): how, in words, when the indexer did not fail: it
   *  timed out, or the request was never sent. It is not asked again in this search then (`timedOut`). */
  private missedAnswer(error: { code?: string; name?: string }): string | undefined {
    this.unanswered = true;
    const dropped = this.list?.droppedBy(error);
    if (!dropped && error?.code !== 'ECONNABORTED' && error?.name !== 'TimeoutError') return undefined;
    this.timedOut = true;
    if (dropped) {
      this.unsent = true;
      return 'was not asked: nobody waits for this list any more';
    }
    if (error instanceof NoTurnError) {
      this.unsent = true;
      if (this.list) this.list.unasked = true;
      return `had no turn for it within ${this.getTimeoutSeconds()}s: not asked`;
    }
    this.silent = true;
    return `timed out after ${this.getTimeoutSeconds()}s`;
  }

  /** How long (ms) it only waited for its turn in the indexer's line: no part of the indexer's own time. */
  get waitedMs(): number { return this.out.waitedMs; }

  /** Whether every request of this search was answered (none timed out or failed): only then did a way that found
   *  nothing miss, so Search memory forgets it. */
  allAnswered(): boolean {
    return !this.timedOut && !this.unanswered;
  }

  /** Whether a request of this search was answered: an indexer none of whose requests was (an error, "limit reached",
   *  a timeout) gave Kaiju Search no answer (backup indexers). A kept answer counts only when no request failed. */
  answeredAny(): boolean {
    return this.answered > 0 || (this.kept > 0 && this.allAnswered());
  }

  /** Whether the indexer answered a request since this search began: kept answers alone do not say so. */
  answersNow(): boolean {
    return this.answered > 0;
  }

  /** Whether this search was answered without a request of its own (from the search cache, or by another list's
   *  request), or none of its requests was sent: it says nothing of how fast the indexer is, or whether it answers now. */
  askedNothing(): boolean {
    if (this.sent > 0 || this.silent || this.firstFailure !== undefined) return false;
    return this.unsent || (this.answered + this.kept > 0 && this.allAnswered());
  }

  /**
   * Why this indexer's search failed, in words, when it did: none of its requests was answered and one got an error (an
   * error reply such as a reset key's, an HTTP error, no connection). Undefined when one was answered, or when the others
   * only timed out (`timedOut`) or were held back as it rests. The orchestrator keeps it as the indexer's last search, which Status and the Indexers page
   * read (these errors were once swallowed as "no results").
   */
  failure(): string | undefined {
    return this.answered === 0 ? this.firstFailure : undefined;
  }

  /** The indexer was asked nothing, as it rests or refused the key: no search of it, failed or not. */
  notAsked(): boolean {
    return this.answered === 0 && !this.timedOut && this.firstFailure === undefined && this.heldBack !== undefined;
  }

  /** Keeps why a request failed; true when it was never sent, which is no error to log. */
  private noteFailure(error: any): boolean {
    if (error instanceof IndexerNotAskedError) {
      if (this.heldBack === undefined) slog(`🧊 ${error.message}`);
      this.heldBack ??= error.message;
      return true;
    }
    this.firstFailure ??= failureWords(error);
    return false;
  }

  /** One page of a search. The day's use the indexer reports in it is kept for the Indexers page, unless the page was
   *  kept: its numbers are of an earlier time. */
  private async askPage(params: Record<string, string | number>, page: number, inLine: InLine) {
    const { list } = this, options = { timeoutMs: this.getTimeoutMs(), page };
    const { reply, from } = await (list
      ? list.asking(this.indexer.name, inLine, (forList, stop) => askSearchPage(this.indexer, params, { ...options, for: forList, stop }))
      : askSearchPage(this.indexer, params, { ...options, for: { what: 'page' } }));
    slog(from === 'kept' ? '🗃️  The same search was answered in the last 30 minutes: taken from memory' : '✅ Response received');
    if (from === 'kept') {
      this.kept++;
      return reply;
    }
    this.answered++;
    if (from === 'sent') this.sent++;
    noteApiLimits(this.indexer.name, reply.apiLimits);
    return reply;
  }

  // Resolved timeout in ms: SEARCH_TIMEOUT override, else the fixed default (15s).
  private getTimeoutMs(): number {
    return this.getTimeoutSeconds() * 1000;
  }

  // Effective timeout in seconds (for log lines).
  private getTimeoutSeconds(): number {
    return config.searchTimeoutOverride ?? DEFAULT_INDEXER_TIMEOUT_SECONDS;
  }

  // Formatted `[timeout=Ns]` label for inline log lines.
  private timeoutLabel(): string {
    return `[timeout=${this.getTimeoutSeconds()}s]`;
  }

  /** A search's releases: its first page, whose failure is the search's, and the further ones while the indexer says
   *  there are more; one of those that fails ends the paging, with what came kept. */
  private askPages(params: Record<string, string | number>, further?: boolean, maxExtraPages?: number, keep?: (results: NZBSearchResult[]) => NZBSearchResult[]): Promise<NZBSearchResult[]> {
    return this.step.during(step => this.out.during(own => this.askEachPage(waits => { step(waits); own(waits); }, params, further, maxExtraPages, keep)));
  }

  private async askEachPage(inLine: InLine, params: Record<string, string | number>, further = this.indexer.pagination === true, maxExtraPages = this.indexer.maxPages ?? 3, keep?: (results: NZBSearchResult[]) => NZBSearchResult[]): Promise<NZBSearchResult[]> {
    const { results, total } = await this.askPage(params, 1, inLine);
    slog(`   📦 Found ${results.length} results${total ? ` (total: ${total})` : ''}`);
    if (!further || !total) return results;
    for (let page = 2; page <= maxExtraPages + 1 && results.length < total; page++) {
      if (this.list?.oneByOne?.enough(this.indexer.name, keep ? keep(results) : results)) break;
      slog(`   📄 Fetching page ${page} (offset ${results.length})...`);
      try {
        const pageData = await this.askPage({ ...params, offset: results.length }, page, inLine);
        if (pageData.results.length === 0) break;
        results.push(...pageData.results);
        slog(`   📄 Page ${page}: +${pageData.results.length} (total so far: ${results.length})`);
      } catch (pageError: any) {
        const missed = this.missedAnswer(pageError);
        if (missed) slog(`⏱️  ${this.indexer.name} pagination page ${page} ${missed}`);
        else this.noteFailure(pageError); // the first page may have been a kept one: then nothing was answered
        slog(`   ⚠️  Pagination page ${page} failed: ${pageError.message}`);
        break;
      }
    }
    return results;
  }

  async search(query: string, category?: string, paginationOverride?: { enabled: boolean; maxPages: number }, keep?: (results: NZBSearchResult[]) => NZBSearchResult[]): Promise<NZBSearchResult[]> {
    // Every name query leaves for the indexer here, and only in Latin letters: one
    // with another script's letter is dropped, with a step line naming it.
    if (!inLatinLetters(query)) {
      logStep({ step: 'search', ms: 0, source: this.indexer.name, never_asked: query, why: 'not in Latin letters' });
      return [];
    }
    try {
      const effectiveUrl = this.indexer.url;

      const params: any = {
        t: 'search',
        apikey: this.indexer.apiKey,
        q: query,
        extended: 1,
      };

      if (category) {
        params.cat = category;
      }

      slog(`🔍 Searching ${this.indexer.name}: ${effectiveUrl} ${this.timeoutLabel()}`);
      slog(`   Query: "${named(query)}", Category: ${category || 'all'}`);

      return await this.askPages(params, paginationOverride?.enabled ?? (this.indexer.pagination === true), paginationOverride?.maxPages ?? (this.indexer.maxPages ?? 3), keep);
    } catch (error: any) {
      const missed = this.missedAnswer(error);
      if (missed) {
        slog(`⏱️  ${this.indexer.name} ${missed}`);
      } else if (!this.noteFailure(error)) {
        console.error(`❌ Search error for ${this.indexer.name}:`);
        if (error.response) {
          console.error(`   Status: ${error.response.status}`);
          const snippet = typeof error.response.data === 'string'
            ? cleanIndexerWords(error.response.data, { url: this.indexer.url, finalUrl: finalUrlOf(error.response), params: { apikey: this.indexer.apiKey, q: query }, names: [query], maxChars: 200 })
            : '';
          console.error(`   Data: ${named(snippet)}`);
        } else {
          console.error(`   ${error.message}`);
        }
      }
      return [];
    }
  }

  async searchMovie(...args: Parameters<UsenetSearcher['askMovie']>): Promise<NZBSearchResult[]> {
    return withSearchIndexer(this.indexer.name, () => this.askMovie(...args));
  }

  private async askMovie(imdbId: string, title: string, year?: string, country?: string, externalId?: { idParam: string; idValue: string }, searchMethod?: string, additionalTitles?: string[], titleYear?: string): Promise<NZBSearchResult[]> {
    try {
      const method = searchMethod || 'imdb'; // Kaiju Search names the way of every query

      // Text-based search
      if (method === 'text') {
        slog(`🔍 Movie text search for: ${named(title)} ${year || ''}`);
        const query = stripDiacritics(year ? `${title} ${year}` : title);
        const keep = (rs: NZBSearchResult[]) => rs.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
        const results = await this.search(query, '2000', undefined, keep); // Category 2000 = Movies
        const before = results.length;
        const filtered = keep(results);
        if (before !== filtered.length) {
          const removed = results.filter(r => !nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
          slog(`   🎯 Title filter: ${before} → ${filtered.length} (removed ${removed.length} mismatches)`);
          removed.forEach(r => slog(`      ✂️  ${named(r.title)}`));
        }
        return filtered;
      }

      if (method !== 'imdb' && method !== 'text' && !externalId) {
        slog(`⚠️  ${method} ID unavailable for ${this.indexer.name} — skipping`);
        return [];
      }

      // ID-based search (IMDB, TMDB, TVDB)
      const effectiveUrl = this.indexer.url;

      const params: any = {
        t: 'movie',  // movie-search function
        apikey: this.indexer.apiKey,
        extended: 1,
      };

      if (externalId) {
        params[externalId.idParam] = externalId.idValue;
        slog(`🔍 Movie search for ${externalId.idParam}: ${named(externalId.idValue)} ${this.timeoutLabel()}`);
      } else if (imdbId.startsWith('tt')) {
        params.imdbid = imdbId.replace('tt', '');  // Remove 'tt' prefix
        slog(`🔍 Movie search for IMDB: ${imdbId} ${this.timeoutLabel()}`);
      } else {
        slog(`⚠️  Movie imdb-method search skipped: no externalId and imdbId "${imdbId}" is not a tt-prefixed IMDB id`);
        return [];
      }
      slog(`🔍 Searching ${this.indexer.name}: ${effectiveUrl}`);

      return await this.askPages(params);
    } catch (error: any) {
      const missed = this.missedAnswer(error);
      if (missed) {
        slog(`⏱️  ${this.indexer.name} ${missed}`);
      } else if (!this.noteFailure(error)) {
        console.error(`❌ Movie search error for ${this.indexer.name}:`);
        if (error.response) {
          console.error(`   Status: ${error.response.status}`);
        } else {
          console.error(`   ${error.message}`);
        }
      }
      return [];
    }
  }

  /**
   * A film's last search, asked only when its movie search found nothing: its main name (`mainName`) with no
   * year, in Movies (2000) and TV > Anime (5070), where anime groups post a film with no year and no IMDb id. One
   * request: no further pages, whatever the indexer's pagination. Kept: what the name filters keep, and a release the
   * yearless film rule fits (`yearlessFilmKeeps`).
   */
  async searchMovieYearless(title: string, year?: string, country?: string, additionalTitles?: string[], titleYear?: string): Promise<NZBSearchResult[]> {
    return withSearchIndexer(this.indexer.name, async () => {
      const query = stripDiacritics(mainName(title));
      slog(`🔍 Yearless film search for: ${named(query)}`);
      const results = await this.search(query, YEARLESS_FILM_CATEGORIES, { enabled: false, maxPages: 0 });
      const filtered = results.filter(r => yearlessFilmKeeps(title, r.title, year, country, additionalTitles, titleYear));
      if (results.length !== filtered.length) slog(`   🎯 Title filter: ${results.length} → ${filtered.length}`);
      return filtered;
    });
  }

  async searchTVShow(...args: Parameters<UsenetSearcher['askTVShow']>): Promise<NZBSearchResult[]> {
    return withSearchIndexer(this.indexer.name, () => this.askTVShow(...args));
  }

  private async askTVShow(
    imdbId: string,
    title: string,
    season: number,
    episode: number,
    episodesInSeason?: number,
    year?: string,
    country?: string,
    externalId?: { idParam: string; idValue: string },
    searchMethod?: string,
    additionalTitles?: string[],
    titleYear?: string,
    options?: { numberingScheme?: 'seasonal' | 'absolute' | 'number' | 'date'; absoluteEp?: number; airedDate?: string; includePacks?: boolean },
  ): Promise<NZBSearchResult[]> {
    try {
      const method = searchMethod || 'imdb'; // Kaiju Search names the way of every query

      // Text-based search
      if (method === 'text') {
        const s = season.toString().padStart(2, '0');
        const e = episode.toString().padStart(2, '0');
        const isAbsolute = options?.numberingScheme === 'absolute' && options.absoluteEp !== undefined;
        // An anime's episode by its number alone, as fansubs name it ("One Piece - 1071"): asked "Title 1071".
        const isNumber = options?.numberingScheme === 'number' && options.absoluteEp !== undefined;
        // Date-numbered query: substitute YYYY.MM.DD for SxxExx. Used by the
        // alias fallback when TVDB has an aired date and releases are dated
        // rather than season/episode-numbered (e.g. daily talk shows).
        const isDate = options?.numberingScheme === 'date' && typeof options.airedDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(options.airedDate);
        const dateDotted = isDate ? options!.airedDate!.slice(0, 10).replace(/-/g, '.') : '';
        const query = isAbsolute || isNumber
          ? stripDiacritics(`${title} ${isAbsolute ? 'E' : ''}${options!.absoluteEp!.toString().padStart(2, '0')}`)
          : isDate
            ? stripDiacritics(`${title} ${dateDotted}`)
            : stripDiacritics(`${title} S${s}E${e}`);
        // On absolute-numbering retries, strip the bare E\d token before
        // matching: extractTitleFromRelease only anchors on SxxExx, so the
        // extracted title would retain the bare E\d and fail equality. The
        // \b boundary leaves "S03E23" untouched.
        // On date-numbered retries the same problem exists for embedded dates
        // (`Show.2024.05.21` extracts as `Show 2024 05 21`), so strip
        // `YYYY[.\s_-]MM[.\s_-]DD` runs from the candidate before matching.
        const datePattern = /\b(?:19|20)\d{2}[.\s_-]?(?:0[1-9]|1[0-2])[.\s_-]?(?:0[1-9]|[12]\d|3[01])\b/g;
        const matchTitle = isAbsolute
          ? (s: string) => s.replace(/\bE\d{1,3}\b/i, ' ').replace(/\s+/g, ' ')
          : isDate
            ? (s: string) => s.replace(datePattern, ' ').replace(/\s+/g, ' ')
            : (s: string) => s;

        const wantPacks = options?.includePacks !== false;
        const includeSeasonPacks = wantPacks && !isAbsolute && !isNumber && !isDate && SEARCH_SWITCHES.includeSeasonPacks;
        const includeMultiSeasonPacks = wantPacks && !isAbsolute && !isNumber && !isDate && SEARCH_SWITCHES.includeMultiSeasonPacks;

        const tasks: (() => Promise<NZBSearchResult[]>)[] = [];

        // Primary episode fetch + filter, run as a parallel task alongside
        // pack queries. Wrapped in withSubBuffer so its filter logs render in
        // a contiguous block even though pack-task logs are interleaved.
        tasks.push(() => withSubBuffer(`TV text search [${this.indexer.name}] "${named(query)}"`, async () => {
          slog(`🔍 [${this.indexer.name}] TV text search for: ${named(query)}`);
          let dateOk: ((r: NZBSearchResult) => boolean) | undefined;
          let titleOk: ((r: NZBSearchResult) => boolean) | undefined;
          let matches: ((r: NZBSearchResult) => boolean) | undefined;
          if (isDate) {
            const [y, mo, d] = options!.airedDate!.slice(0, 10).split('-');
            const requestedDate = new RegExp(`\\b${y}[.\\s_-]?${mo}[.\\s_-]?${d}\\b`);
            dateOk = (r: NZBSearchResult) => requestedDate.test(r.title);
            const normExpected = normalizeTitle(title);
            titleOk = (r: NZBSearchResult): boolean => {
              const cleaned = matchTitle(r.title);
              const extractedNorm = normalizeTitle(extractTitleFromRelease(cleaned));
              return normExpected.length > 0 && extractedNorm.startsWith(normExpected);
            };
          } else {
            const seasonOk = (resultTitle: string): boolean => {
              if (!isAbsolute) return true;
              const seasonTokens = extractSeasonTokens(resultTitle);
              return seasonTokens.length === 0 || seasonTokens.includes(season);
            };
            matches = (r: NZBSearchResult) =>
              nameKeeps(title, matchTitle(r.title), year, country, additionalTitles, titleYear)
              && seasonOk(r.title);
          }
          const keep = (rs: NZBSearchResult[]) => (isDate ? rs.filter(dateOk!).filter(titleOk!) : rs.filter(matches!));
          const results = await this.search(query, '5000', undefined, keep); // Category 5000 = TV
          const before = results.length;
          let filtered: NZBSearchResult[];
          let removed: NZBSearchResult[];
          if (isDate) {
            // Date-numbered match runs in two passes so each rejection cause
            // shows up in its own log block, matching the convention used by
            // the title / remake / multi-episode / disabled-encodes filters.
            //
            // Pass 1: date filter. The indexer treats the date tokens as fuzzy
            // keywords and returns releases dated any day that share the title
            // (e.g. a query for a daily-show title with a specific date can
            // bring back hits from neighbouring dates). Re-verify the requested
            // air date is present in the release title.
            const dateFiltered = results.filter(dateOk!);
            if (before !== dateFiltered.length) {
              const wrongDate = results.filter(r => !dateOk!(r));
              slog(`   🎯 [${this.indexer.name}] Date filter: ${before} → ${dateFiltered.length} (removed ${wrongDate.length} wrong date${wrongDate.length === 1 ? '' : 's'})`);
              wrongDate.forEach(r => slog(`      ✂️  ${named(r.title)}`));
            }

            // Pass 2: title filter. Daily/talk-show releases append the guest
            // name after the air date, so the extracted title for
            // `Show.<date>.Guest...` is `Show Guest` rather than `Show`.
            // Standard exact-title equality fails; require the alias to be a
            // prefix of the extracted release title instead.
            filtered = dateFiltered.filter(titleOk!);
            removed = dateFiltered.filter(r => !titleOk!(r));
            if (dateFiltered.length !== filtered.length) {
              slog(`   🎯 [${this.indexer.name}] Title filter: ${dateFiltered.length} → ${filtered.length} (removed ${removed.length} mismatches)`);
              removed.forEach(r => slog(`      ✂️  ${named(r.title)}`));
            }
          } else {
            // On absolute-numbering retries, also reject results whose title carries
            // an Sxx token that doesn't match the requested season. Catches
            // non-absolute shows whose absolute query accidentally surfaced
            // wrong-season episodes. Releases without any Sxx token (anime
            // "Show E150" form) still pass.
            filtered = results.filter(matches!);
            removed = results.filter(r => !matches!(r));
            if (before !== filtered.length) {
              slog(`   🎯 [${this.indexer.name}] Title filter: ${before} → ${filtered.length} (removed ${removed.length} mismatches)`);
              removed.forEach(r => slog(`      ✂️  ${named(r.title)}`));
            }
          }
          return filtered;
        }));

        tasks.push(...this.buildPackTasks({
          title, season, episode, episodesInSeason, year, country, additionalTitles, titleYear,
          includeSeasonPacks, includeMultiSeasonPacks, subBuffer: 'withIndexer', logStart: true, detailedSeasonLog: true,
        }));

        const allArrays = await runSearches(tasks, this.list?.oneByOne, got => [this.indexer.name, got]);
        return allArrays.flat();
      }

      if (method !== 'imdb' && method !== 'text' && !externalId) {
        slog(`⚠️  ${method} ID unavailable for ${this.indexer.name} — skipping`);
        return [];
      }

      // ID-based search (IMDB, TMDB, TVDB)
      const effectiveUrl = this.indexer.url;

      const params: any = {
        t: 'tvsearch',  // TV search function
        apikey: this.indexer.apiKey,
        season: season,
        ep: episode,
        extended: 1,
      };

      if (externalId) {
        params[externalId.idParam] = externalId.idValue;
        slog(`🔍 TV search for ${externalId.idParam}: ${named(externalId.idValue)} S${season.toString().padStart(2, '0')}E${episode.toString().padStart(2, '0')} ${this.timeoutLabel()}`);
      } else if (imdbId.startsWith('tt')) {
        params.imdbid = imdbId.replace('tt', '');  // Remove 'tt' prefix
        slog(`🔍 TV search for IMDB: ${imdbId} S${season.toString().padStart(2, '0')}E${episode.toString().padStart(2, '0')} ${this.timeoutLabel()}`);
      } else {
        slog(`⚠️  TV imdb-method search skipped: no externalId and imdbId "${imdbId}" is not a tt-prefixed IMDB id`);
        return [];
      }
      slog(`🔍 Searching ${this.indexer.name}: ${effectiveUrl}`);

      // Absorb timeout on the main request so the outer flow still reaches the
      // season-pack block below. A season-pack query is semantically a different
      // search (`S01` vs `S01E01`), not a retry, it deserves its own attempt
      // even when the episode search timed out. Pack queries below recurse
      // through `this.search()`.
      let results: NZBSearchResult[] = [];
      try {
        results = await this.askPages(params);
      } catch (error: any) {
        const missed = this.missedAnswer(error);
        if (missed) {
          slog(`⏱️  ${this.indexer.name} ${missed}`);
          // results stays []; outer flow continues to season-pack
        } else {
          throw error; // bubble non-timeout errors to the outer catch
        }
      }

      const wantPacks = options?.includePacks !== false;
      const packTasks = title ? this.buildPackTasks({
        title, season, episode, episodesInSeason, year, country, additionalTitles, titleYear,
        includeSeasonPacks: wantPacks && SEARCH_SWITCHES.includeSeasonPacks && !!episodesInSeason,
        includeMultiSeasonPacks: wantPacks && SEARCH_SWITCHES.includeMultiSeasonPacks,
        subBuffer: 'none', logStart: true,
      }) : [];

      const packResultsArrays = this.list?.oneByOne?.enough(this.indexer.name, results) ? [] : await runSearches(packTasks, this.list?.oneByOne, got => [this.indexer.name, got]);
      for (const arr of packResultsArrays) results.push(...arr);

      return results;
    } catch (error: any) {
      const missed = this.missedAnswer(error);
      if (missed) {
        slog(`⏱️  ${this.indexer.name} ${missed}`);
      } else if (!this.noteFailure(error)) {
        console.error(`❌ TV search error for ${this.indexer.name}:`);
        if (error.response) {
          console.error(`   Status: ${error.response.status}`);
        } else {
          console.error(`   ${error.message}`);
        }
      }
      return [];
    }
  }

  /**
   * Standalone pack-query runner (season pack + multi-season fanout).
   * Used by callers that want pack queries to fire concurrently with
   * episode-method searches rather than inline. Returns the union of
   * all matching packs across the pack-query types.
   */
  async searchTVShowPacks(...args: Parameters<UsenetSearcher['askTVShowPacks']>): Promise<NZBSearchResult[]> {
    return withSearchIndexer(this.indexer.name, () => this.askTVShowPacks(...args));
  }

  private async askTVShowPacks(
    title: string,
    season: number,
    episode: number,
    episodesInSeason: number | undefined,
    year: string | undefined,
    country: string | undefined,
    additionalTitles: string[] | undefined,
    titleYear: string | undefined,
    options?: { numberingScheme?: 'seasonal' | 'absolute' | 'date' },
  ): Promise<NZBSearchResult[]> {
    if (!title) return [];
    const isAbsolute = options?.numberingScheme === 'absolute';
    const isDate = options?.numberingScheme === 'date';
    if (isAbsolute || isDate) return [];

    const packTasks = this.buildPackTasks({
      title, season, episode, episodesInSeason, year, country, additionalTitles, titleYear,
      includeSeasonPacks: SEARCH_SWITCHES.includeSeasonPacks && !!episodesInSeason,
      includeMultiSeasonPacks: SEARCH_SWITCHES.includeMultiSeasonPacks,
      subBuffer: 'plain', logStart: false,
    });

    const arrays = await runSearches(packTasks, this.list?.oneByOne, got => [this.indexer.name, got]);
    return arrays.flat();
  }

  /** Builds season-pack and multi-season-fanout search tasks shared across TV text, TV ID, and standalone pack searches. */
  private buildPackTasks(opts: {
    title: string;
    season: number;
    episode: number;
    episodesInSeason: number | undefined;
    year: string | undefined;
    country: string | undefined;
    additionalTitles: string[] | undefined;
    titleYear: string | undefined;
    includeSeasonPacks: boolean;
    includeMultiSeasonPacks: boolean;
    subBuffer: 'none' | 'plain' | 'withIndexer';
    logStart: boolean;
    detailedSeasonLog?: boolean;
  }): (() => Promise<NZBSearchResult[]>)[] {
    const { title, season, episode, episodesInSeason, year, country, additionalTitles, titleYear, includeSeasonPacks, includeMultiSeasonPacks, subBuffer, logStart, detailedSeasonLog } = opts;
    const tasks: (() => Promise<NZBSearchResult[]>)[] = [];
    const wrap = (label: string, fn: () => Promise<NZBSearchResult[]>) =>
      (subBuffer === 'none' ? fn() : withSubBuffer(label, fn));

    if (includeSeasonPacks) {
      const seasonPackPagination = buildSeasonPackPaginationMaxPages(SEARCH_SWITCHES);
      const s = season.toString().padStart(2, '0');
      const packQuery = stripDiacritics(`${title} S${s}`);
      const keepPacks = (rs: NZBSearchResult[]) => keptFromSeasonSearch(rs.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear)), season, episode, episodesInSeason);
      const label = subBuffer === 'withIndexer' ? `Season pack [${this.indexer.name}]: ${named(packQuery)}` : `Season pack: ${named(packQuery)}`;
      tasks.push(() => wrap(label, async () => {
        if (logStart) slog(`🔍 [${this.indexer.name}] Season pack search for: ${named(packQuery)}`);
        const packResults = await this.search(packQuery, '5000', seasonPackPagination, keepPacks);
        const filteredPacks = keepPacks(packResults);
        if (packResults.length !== filteredPacks.length) {
          const keptLinks = new Set(filteredPacks.map(p => p.link));
          const removedPacks = packResults.filter(r => !keptLinks.has(r.link));
          slog(`   📦 [${this.indexer.name}] Season pack filter: ${packResults.length} → ${filteredPacks.length} (removed ${removedPacks.length} mismatches)`);
          removedPacks.forEach(r => slog(`      ✂️  ${named(r.title)}`));
        }
        if (filteredPacks.length > 0) {
          const suffix = detailedSeasonLog ? (episodesInSeason ? ` (${episodesInSeason} eps/season, est. size per ep)` : ' (full pack size, episode count unknown)') : '';
          slog(`   📦 [${this.indexer.name}] Found ${filteredPacks.length} season packs and multi-episode files${suffix}`);
        }
        return filteredPacks;
      }));
    }

    if (season > 1 && includeMultiSeasonPacks) {
      const fanoutPagination = buildSeriesPackPaginationMaxPages(SEARCH_SWITCHES);
      const fanoutQuery = stripDiacritics(`${title} S01`);
      const keepFanout = (rs: NZBSearchResult[]) => tagSeasonPack(rs.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear)), season, episodesInSeason);
      const label = subBuffer === 'withIndexer' ? `Multi-season fanout [${this.indexer.name}]: ${named(fanoutQuery)}` : `Multi-season fanout: ${named(fanoutQuery)}`;
      tasks.push(() => wrap(label, async () => {
        if (logStart) slog(`🔍 [${this.indexer.name}] Multi-season fanout query: ${named(fanoutQuery)}`);
        const fanoutResults = await this.search(fanoutQuery, '5000', fanoutPagination, keepFanout);
        const fanoutPacks = keepFanout(fanoutResults);
        if (fanoutResults.length !== fanoutPacks.length) {
          slog(`   📦 [${this.indexer.name}] Multi-season fanout filter: ${fanoutResults.length} → ${fanoutPacks.length}`);
        }
        if (fanoutPacks.length > 0) {
          slog(`   📦 [${this.indexer.name}] Found ${fanoutPacks.length} multi-season pack(s) covering S${season}`);
        }
        return fanoutPacks;
      }));
    }

    return tasks;
  }
}
