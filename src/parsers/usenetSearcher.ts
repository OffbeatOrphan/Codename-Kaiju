/**
 * UsenetSearcher class — wraps a single Newznab indexer.
 *
 * Provides generic search, movie search (IMDB/TMDB/TVDB/text), and
 * TV show search (IMDB/TMDB/TVDB/text) with pagination,
 * routing, season-pack detection, and text-match filtering.
 */

import { nameKeeps, withSearchIndexer, mainName, yearlessFilmKeeps, episodesInRun } from './searchFlow.js';
import axios from 'axios';
import { UsenetIndexer, NZBSearchResult, DEFAULT_INDEXER_TIMEOUT_SECONDS } from '../types.js';
import { config } from '../config/index.js';
import { SEARCH_SWITCHES } from '../config/searchSwitches.js';
import { userAgent } from '../userAgent.js';
import { getAxiosProxyConfig, probeSearchExitIp } from '../proxy.js';
import { parseNewznabXmlWithMeta, NewznabErrorReply } from './newznabClient.js';
import { stripDiacritics, tagSeasonPack, normalizeTitle, extractTitleFromRelease, runSeriesPackQueries, buildSeriesPackPaginationMaxPages, buildSeasonPackPaginationMaxPages, extractSeasonTokens } from './titleMatching.js';
import { slog, withSubBuffer } from './searchLogger.js';
import { timeIndexerPage, logStep } from '../utils/stepTiming.js';
import { inLatinLetters } from '../anime/otherNames.js';
import { noteApiLimits } from '../indexers/usage.js';
import { named } from '../utils/appLog.js';

// Return the proxy exit IP only when pre- and post-request probes agree.
// A disagreement means the VPN rotated while the axios call was in flight;
// the request may have exited on either IP, so stamping either one risks a
// search/grab mismatch the verifier cannot detect. Returning undefined makes
// the grab fail closed with "baseline unavailable" instead.
function consensusSearchIp(preIp: string | undefined, postIp: string | undefined, indexerName: string, opLabel: string): string | undefined {
  if (preIp && postIp && preIp === postIp) return preIp;
  if (preIp && postIp && preIp !== postIp) {
    console.warn(`🔒 ⚠️ [${indexerName}] proxy IP changed mid-${opLabel} (${preIp} → ${postIp}), skipping IP stamp`);
  }
  return undefined;
}

/** The categories of a film's last search: Movies, and TV > Anime, where anime groups post films too. */
export const YEARLESS_FILM_CATEGORIES = '2000,5070';

/** A failed request in words: the indexer's error reply, its HTTP answer, or why it couldn't be reached. */
function failureWords(error: any): string {
  if (error instanceof NewznabErrorReply) return error.message;
  const r = error?.response;
  if (r?.status) return `the indexer answered ${r.status}${r.statusText ? ` ${r.statusText}` : ''}`;
  return error?.code ? `couldn't reach the indexer (${error.code})` : error?.message || 'the request failed';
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
  /** Requests whose reply was read, and why the first failed request failed. */
  private answered = 0;
  private firstFailure: string | undefined;

  constructor(private indexer: UsenetIndexer) {}

  /** A request of this search got no answer (Search memory's miss): true when it timed out, false when it failed. */
  private missedAnswer(error: { code?: string }): boolean {
    this.unanswered = true;
    if (error?.code !== 'ECONNABORTED') return false;
    this.timedOut = true;
    return true;
  }

  /** Whether every request of this search was answered (none timed out or failed): only then did a way that found
   *  nothing miss, so Search memory forgets it. */
  allAnswered(): boolean {
    return !this.timedOut && !this.unanswered;
  }

  /** Whether a request of this search was answered: an indexer none of whose requests was (an error, "limit reached",
   *  a timeout) gave Kaiju Search no answer (backup indexers). */
  answeredAny(): boolean {
    return this.answered > 0;
  }

  /**
   * Why this indexer's search failed, in words, when it did: none of its requests was answered and one got an error (an
   * error reply such as a reset key's, an HTTP error, no connection). Undefined when one was answered, or when it only
   * timed out (`timedOut`). The orchestrator keeps it as the indexer's last search, which Status and the Indexers page
   * read (these errors were once swallowed as "no results").
   */
  failure(): string | undefined {
    return this.answered === 0 ? this.firstFailure : undefined;
  }

  private noteFailure(error: any): void {
    this.firstFailure ??= failureWords(error);
  }

  /** A search reply's releases. The day's use the indexer reports in it is kept for the Indexers page. */
  private async parseReply(xml: string) {
    let parsed;
    try {
      parsed = await parseNewznabXmlWithMeta(xml);
    } catch (err) {
      throw err instanceof NewznabErrorReply ? err : new Error('the indexer\'s answer was not a Newznab reply', { cause: err });
    }
    this.answered++;
    noteApiLimits(this.indexer.name, parsed.apiLimits);
    return parsed;
  }

  // Resolved timeout in ms, or undefined when timeouts are disabled.
  private getTimeoutMs(): number | undefined {
    if (this.indexer.timeoutEnabled === false) return undefined;
    return (this.indexer.timeout ?? DEFAULT_INDEXER_TIMEOUT_SECONDS) * 1000;
  }

  // Effective timeout in seconds (for log lines); undefined when disabled.
  private getTimeoutSeconds(): number | undefined {
    if (this.indexer.timeoutEnabled === false) return undefined;
    return this.indexer.timeout ?? DEFAULT_INDEXER_TIMEOUT_SECONDS;
  }

  // Formatted `[timeout=Ns]` or `[timeout=disabled]` label for inline log lines.
  private timeoutLabel(): string {
    const s = this.getTimeoutSeconds();
    return `[timeout=${s === undefined ? 'disabled' : `${s}s`}]`;
  }

  async search(query: string, category?: string, paginationOverride?: { enabled: boolean; maxPages: number }): Promise<NZBSearchResult[]> {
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

      const ua = userAgent();

      // Double-probe (pre/post) and stamp only on agreement; if the VPN
      // rotated during the axios call, neither IP is trustworthy and we
      // leave searchExitIp undefined so the grab fails closed instead of
      // racing the verifier into a false match. See consensusSearchIp.
      const preIp = await probeSearchExitIp(this.indexer.url, 'search', this.indexer.name, true);
      const response = await timeIndexerPage(this.indexer.name, 1, () => axios.get(effectiveUrl, {
        params,
        timeout: this.getTimeoutMs(),
        headers: { 'User-Agent': ua },
        ...getAxiosProxyConfig(this.indexer.url, this.indexer.name),
      }));
      const postIp = await probeSearchExitIp(this.indexer.url, 'search', this.indexer.name);
      const searchExitIp = consensusSearchIp(preIp, postIp, this.indexer.name, 'search');

      slog(`✅ Response received (${response.status}), parsing...`);

      const { results, total } = await this.parseReply(response.data);
      slog(`   📦 Found ${results.length} results${total ? ` (total: ${total})` : ''}`);

      if (searchExitIp) {
        for (const result of results) result.searchExitIp = searchExitIp;
      }

      // Pagination: fetch additional pages if enabled and more results available
      const paginationEnabled = paginationOverride?.enabled ?? (this.indexer.pagination === true);
      const maxExtraPages = paginationOverride?.maxPages ?? (this.indexer.maxPages ?? 3);
      if (paginationEnabled && total && results.length < total) {
        let currentOffset = results.length;

        for (let page = 2; page <= maxExtraPages + 1 && currentOffset < total; page++) {
          slog(`   📄 Fetching page ${page} (offset ${currentOffset})...`);
          try {
            // Double-probe per page so a rotation during this page's axios
            // call can't stamp the wrong IP. See consensusSearchIp.
            const pagePreIp = await probeSearchExitIp(this.indexer.url, 'search', this.indexer.name, true);
            const pageResponse = await timeIndexerPage(this.indexer.name, page, () => axios.get(effectiveUrl, {
              params: { ...params, offset: currentOffset },
              timeout: this.getTimeoutMs(),
              headers: { 'User-Agent': ua },
              ...getAxiosProxyConfig(this.indexer.url, this.indexer.name),
            }));
            const pagePostIp = await probeSearchExitIp(this.indexer.url, 'search', this.indexer.name);
            const pageExitIp = consensusSearchIp(pagePreIp, pagePostIp, this.indexer.name, 'search');

            const pageData = await this.parseReply(pageResponse.data);
            if (pageData.results.length === 0) break;

            if (pageExitIp) {
              for (const result of pageData.results) result.searchExitIp = pageExitIp;
            }

            results.push(...pageData.results);
            currentOffset += pageData.results.length;
            slog(`   📄 Page ${page}: +${pageData.results.length} (total so far: ${results.length})`);
          } catch (pageError: any) {
            if (this.missedAnswer(pageError)) {
              slog(`⏱️  ${this.indexer.name} pagination page ${page} timed out after ${this.getTimeoutSeconds()}s`);
            }
            slog(`   ⚠️  Pagination page ${page} failed: ${pageError.message}`);
            break;
          }
        }
      }

      return results;
    } catch (error: any) {
      if (this.missedAnswer(error)) {
        slog(`⏱️  ${this.indexer.name} timed out after ${this.getTimeoutSeconds()}s`);
      } else {
        this.noteFailure(error);
        console.error(`❌ Search error for ${this.indexer.name}:`);
        if (error.response) {
          console.error(`   Status: ${error.response.status}`);
          console.error(`   Data: ${named(error.response.data?.substring?.(0, 200))}`);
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
        const results = await this.search(query, '2000'); // Category 2000 = Movies
        const before = results.length;
        const filtered = results.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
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

      const ua = userAgent();

      // Double-probe (pre/post) and stamp only on agreement. See consensusSearchIp.
      const preIp = await probeSearchExitIp(this.indexer.url, 'movie-search', this.indexer.name, true);
      const response = await timeIndexerPage(this.indexer.name, 1, () => axios.get(effectiveUrl, {
        params,
        timeout: this.getTimeoutMs(),
        headers: { 'User-Agent': ua },
        ...getAxiosProxyConfig(this.indexer.url, this.indexer.name),
      }));
      const postIp = await probeSearchExitIp(this.indexer.url, 'movie-search', this.indexer.name);
      const searchExitIp = consensusSearchIp(preIp, postIp, this.indexer.name, 'movie-search');

      slog(`✅ Response received (${response.status}), parsing...`);

      const { results, total } = await this.parseReply(response.data);
      slog(`   📦 Found ${results.length} results${total ? ` (total: ${total})` : ''}`);

      if (searchExitIp) {
        for (const result of results) result.searchExitIp = searchExitIp;
      }

      // Pagination: fetch additional pages if enabled and more results available
      const paginationEnabled = this.indexer.pagination === true;
      const maxExtraPages = this.indexer.maxPages ?? 3;
      if (paginationEnabled && total && results.length < total) {
        let currentOffset = results.length;

        for (let page = 2; page <= maxExtraPages + 1 && currentOffset < total; page++) {
          slog(`   📄 Fetching page ${page} (offset ${currentOffset})...`);
          try {
            // Double-probe per page so a rotation during this page's axios
            // call can't stamp the wrong IP. See consensusSearchIp.
            const pagePreIp = await probeSearchExitIp(this.indexer.url, 'movie-search', this.indexer.name, true);
            const pageResponse = await timeIndexerPage(this.indexer.name, page, () => axios.get(effectiveUrl, {
              params: { ...params, offset: currentOffset },
              timeout: this.getTimeoutMs(),
              headers: { 'User-Agent': ua },
              ...getAxiosProxyConfig(this.indexer.url, this.indexer.name),
            }));
            const pagePostIp = await probeSearchExitIp(this.indexer.url, 'movie-search', this.indexer.name);
            const pageExitIp = consensusSearchIp(pagePreIp, pagePostIp, this.indexer.name, 'movie-search');

            const pageData = await this.parseReply(pageResponse.data);
            if (pageData.results.length === 0) break;

            if (pageExitIp) {
              for (const result of pageData.results) result.searchExitIp = pageExitIp;
            }

            results.push(...pageData.results);
            currentOffset += pageData.results.length;
            slog(`   📄 Page ${page}: +${pageData.results.length} (total so far: ${results.length})`);
          } catch (pageError: any) {
            if (this.missedAnswer(pageError)) {
              slog(`⏱️  ${this.indexer.name} pagination page ${page} timed out after ${this.getTimeoutSeconds()}s`);
            }
            slog(`   ⚠️  Pagination page ${page} failed: ${pageError.message}`);
            break;
          }
        }
      }

      return results;
    } catch (error: any) {
      if (this.missedAnswer(error)) {
        slog(`⏱️  ${this.indexer.name} timed out after ${this.getTimeoutSeconds()}s`);
      } else {
        this.noteFailure(error);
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

        const tasks: Promise<NZBSearchResult[]>[] = [];

        // Primary episode fetch + filter, run as a parallel task alongside
        // pack queries. Wrapped in withSubBuffer so its filter logs render in
        // a contiguous block even though pack-task logs are interleaved.
        tasks.push(withSubBuffer(`TV text search [${this.indexer.name}] "${named(query)}"`, async () => {
          slog(`🔍 [${this.indexer.name}] TV text search for: ${named(query)}`);
          const results = await this.search(query, '5000'); // Category 5000 = TV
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
            const [y, mo, d] = options!.airedDate!.slice(0, 10).split('-');
            const requestedDate = new RegExp(`\\b${y}[.\\s_-]?${mo}[.\\s_-]?${d}\\b`);
            const dateOk = (r: NZBSearchResult) => requestedDate.test(r.title);
            const dateFiltered = results.filter(dateOk);
            if (before !== dateFiltered.length) {
              const wrongDate = results.filter(r => !dateOk(r));
              slog(`   🎯 [${this.indexer.name}] Date filter: ${before} → ${dateFiltered.length} (removed ${wrongDate.length} wrong date${wrongDate.length === 1 ? '' : 's'})`);
              wrongDate.forEach(r => slog(`      ✂️  ${named(r.title)}`));
            }

            // Pass 2: title filter. Daily/talk-show releases append the guest
            // name after the air date, so the extracted title for
            // `Show.<date>.Guest...` is `Show Guest` rather than `Show`.
            // Standard exact-title equality fails; require the alias to be a
            // prefix of the extracted release title instead.
            const normExpected = normalizeTitle(title);
            const titleOk = (r: NZBSearchResult): boolean => {
              const cleaned = matchTitle(r.title);
              const extractedNorm = normalizeTitle(extractTitleFromRelease(cleaned));
              return normExpected.length > 0 && extractedNorm.startsWith(normExpected);
            };
            filtered = dateFiltered.filter(titleOk);
            removed = dateFiltered.filter(r => !titleOk(r));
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
            const seasonOk = (resultTitle: string): boolean => {
              if (!isAbsolute) return true;
              const seasonTokens = extractSeasonTokens(resultTitle);
              return seasonTokens.length === 0 || seasonTokens.includes(season);
            };
            const matches = (r: NZBSearchResult) =>
              nameKeeps(title, matchTitle(r.title), year, country, additionalTitles, titleYear)
              && seasonOk(r.title);
            filtered = results.filter(matches);
            removed = results.filter(r => !matches(r));
            if (before !== filtered.length) {
              slog(`   🎯 [${this.indexer.name}] Title filter: ${before} → ${filtered.length} (removed ${removed.length} mismatches)`);
              removed.forEach(r => slog(`      ✂️  ${named(r.title)}`));
            }
          }
          return filtered;
        }));

        if (includeSeasonPacks) {
          const seasonPackPagination = buildSeasonPackPaginationMaxPages(SEARCH_SWITCHES);
          const packQuery = stripDiacritics(`${title} S${s}`);
          tasks.push(withSubBuffer(`Season pack [${this.indexer.name}]: ${named(packQuery)}`, async () => {
            slog(`🔍 [${this.indexer.name}] Season pack search for: ${named(packQuery)}`);
            const packResults = await this.search(packQuery, '5000', seasonPackPagination);
            const packBefore = packResults.length;
            const titleMatched = packResults.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
            const filteredPacks = keptFromSeasonSearch(titleMatched, season, episode, episodesInSeason);
            if (packBefore !== filteredPacks.length) {
              const keptLinks = new Set(filteredPacks.map(p => p.link));
              const removedPacks = packResults.filter(r => !keptLinks.has(r.link));
              slog(`   📦 [${this.indexer.name}] Season pack filter: ${packBefore} → ${filteredPacks.length} (removed ${removedPacks.length} mismatches)`);
              removedPacks.forEach(r => slog(`      ✂️  ${named(r.title)}`));
            }
            if (filteredPacks.length > 0) {
              slog(`   📦 [${this.indexer.name}] Found ${filteredPacks.length} season packs and multi-episode files${episodesInSeason ? ` (${episodesInSeason} eps/season, est. size per ep)` : ' (full pack size, episode count unknown)'}`);
            }
            return filteredPacks;
          }));
        }

        if (season > 1 && includeMultiSeasonPacks) {
          const fanoutPagination = buildSeriesPackPaginationMaxPages(SEARCH_SWITCHES);
          const fanoutQuery = stripDiacritics(`${title} S01`);
          tasks.push(withSubBuffer(`Multi-season fanout [${this.indexer.name}]: ${named(fanoutQuery)}`, async () => {
            slog(`🔍 [${this.indexer.name}] Multi-season fanout query: ${named(fanoutQuery)}`);
            const fanoutResults = await this.search(fanoutQuery, '5000', fanoutPagination);
            const fanoutMatched = fanoutResults.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
            const fanoutPacks = tagSeasonPack(fanoutMatched, season, episodesInSeason);
            if (fanoutResults.length !== fanoutPacks.length) {
              slog(`   📦 [${this.indexer.name}] Multi-season fanout filter: ${fanoutResults.length} → ${fanoutPacks.length}`);
            }
            if (fanoutPacks.length > 0) {
              slog(`   📦 [${this.indexer.name}] Found ${fanoutPacks.length} multi-season pack(s) covering S${season}`);
            }
            return fanoutPacks;
          }));
        }

        if (includeMultiSeasonPacks) {
          const seriesPagination = buildSeriesPackPaginationMaxPages(SEARCH_SWITCHES);
          tasks.push(withSubBuffer(`Series-pack keyword queries [${this.indexer.name}]`, () => runSeriesPackQueries({
            searchFn: (q) => this.search(q, '5000', seriesPagination),
            title, season, episodesInSeason,
            isTitleMatch: (rt) => nameKeeps(title, rt, year, country, additionalTitles, titleYear),
            searchConfig: SEARCH_SWITCHES,
            logPrefix: this.indexer.name,
          })));
        }

        const allArrays = await Promise.all(tasks);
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

      const ua = userAgent();

      // Absorb timeout on the main request so the outer flow still reaches the
      // season-pack block below. A season-pack query is semantically a different
      // search (`S01` vs `S01E01`), not a retry, it deserves its own attempt
      // even when the episode search timed out. Pack queries below recurse
      // through `this.search()`, which performs its own stamping for those calls.
      let results: NZBSearchResult[] = [];
      let total: number | undefined;
      let searchExitIp: string | undefined;
      try {
        // Double-probe (pre/post) and stamp only on agreement. See consensusSearchIp.
        const preIp = await probeSearchExitIp(this.indexer.url, 'tv-search', this.indexer.name, true);
        const response = await timeIndexerPage(this.indexer.name, 1, () => axios.get(effectiveUrl, {
          params,
          timeout: this.getTimeoutMs(),
          headers: { 'User-Agent': ua },
          ...getAxiosProxyConfig(this.indexer.url, this.indexer.name),
        }));
        const postIp = await probeSearchExitIp(this.indexer.url, 'tv-search', this.indexer.name);
        searchExitIp = consensusSearchIp(preIp, postIp, this.indexer.name, 'tv-search');

        slog(`✅ Response received (${response.status}), parsing...`);

        const parsed = await this.parseReply(response.data);
        results = parsed.results;
        total = parsed.total;
        slog(`   📦 Found ${results.length} results${total ? ` (total: ${total})` : ''}`);

        if (searchExitIp) {
          for (const result of results) result.searchExitIp = searchExitIp;
        }
      } catch (error: any) {
        if (this.missedAnswer(error)) {
          slog(`⏱️  ${this.indexer.name} timed out after ${this.getTimeoutSeconds()}s`);
          // results stays []; outer flow continues to pagination + season-pack
        } else {
          throw error; // bubble non-timeout errors to the outer catch
        }
      }

      // Pagination: fetch additional pages if enabled and more results available
      const paginationEnabled = this.indexer.pagination === true;
      const maxExtraPages = this.indexer.maxPages ?? 3;
      if (paginationEnabled && total && results.length < total) {
        let currentOffset = results.length;

        for (let page = 2; page <= maxExtraPages + 1 && currentOffset < total; page++) {
          slog(`   📄 Fetching page ${page} (offset ${currentOffset})...`);
          try {
            // Double-probe per page so a rotation during this page's axios
            // call can't stamp the wrong IP. See consensusSearchIp.
            const pagePreIp = await probeSearchExitIp(this.indexer.url, 'tv-search', this.indexer.name, true);
            const pageResponse = await timeIndexerPage(this.indexer.name, page, () => axios.get(effectiveUrl, {
              params: { ...params, offset: currentOffset },
              timeout: this.getTimeoutMs(),
              headers: { 'User-Agent': ua },
              ...getAxiosProxyConfig(this.indexer.url, this.indexer.name),
            }));
            const pagePostIp = await probeSearchExitIp(this.indexer.url, 'tv-search', this.indexer.name);
            const pageExitIp = consensusSearchIp(pagePreIp, pagePostIp, this.indexer.name, 'tv-search');

            const pageData = await this.parseReply(pageResponse.data);
            if (pageData.results.length === 0) break;

            if (pageExitIp) {
              for (const result of pageData.results) result.searchExitIp = pageExitIp;
            }

            results.push(...pageData.results);
            currentOffset += pageData.results.length;
            slog(`   📄 Page ${page}: +${pageData.results.length} (total so far: ${results.length})`);
          } catch (pageError: any) {
            if (this.missedAnswer(pageError)) {
              slog(`⏱️  ${this.indexer.name} pagination page ${page} timed out after ${this.getTimeoutSeconds()}s`);
            }
            slog(`   ⚠️  Pagination page ${page} failed: ${pageError.message}`);
            break;
          }
        }
      }

      const packTasks: Promise<NZBSearchResult[]>[] = [];
      const wantPacks = options?.includePacks !== false;

      const includeSeasonPacks = wantPacks && SEARCH_SWITCHES.includeSeasonPacks;
      if (includeSeasonPacks && episodesInSeason && title) {
        const seasonPackPagination = buildSeasonPackPaginationMaxPages(SEARCH_SWITCHES);
        const sp = season.toString().padStart(2, '0');
        const packQuery = stripDiacritics(`${title} S${sp}`);
        slog(`🔍 [${this.indexer.name}] Season pack search for: ${named(packQuery)}`);
        packTasks.push((async () => {
          const packResults = await this.search(packQuery, '5000', seasonPackPagination);
          const titleMatched = packResults.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
          const filteredPacks = keptFromSeasonSearch(titleMatched, season, episode, episodesInSeason);
          if (packResults.length !== filteredPacks.length) {
            const keptLinks = new Set(filteredPacks.map(p => p.link));
            const removedPacks = packResults.filter(r => !keptLinks.has(r.link));
            slog(`   📦 [${this.indexer.name}] Season pack filter: ${packResults.length} → ${filteredPacks.length} (removed ${removedPacks.length} mismatches)`);
            removedPacks.forEach(r => slog(`      ✂️  ${named(r.title)}`));
          }
          if (filteredPacks.length > 0) slog(`   📦 [${this.indexer.name}] Found ${filteredPacks.length} season packs and multi-episode files`);
          return filteredPacks;
        })());
      }

      const includeMultiSeasonPacks = wantPacks && SEARCH_SWITCHES.includeMultiSeasonPacks;
      if (season > 1 && includeMultiSeasonPacks && title) {
        const fanoutPagination = buildSeriesPackPaginationMaxPages(SEARCH_SWITCHES);
        const fanoutQuery = stripDiacritics(`${title} S01`);
        slog(`🔍 [${this.indexer.name}] Multi-season fanout query: ${named(fanoutQuery)}`);
        packTasks.push((async () => {
          const fanoutResults = await this.search(fanoutQuery, '5000', fanoutPagination);
          const fanoutMatched = fanoutResults.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
          const fanoutPacks = tagSeasonPack(fanoutMatched, season, episodesInSeason);
          if (fanoutResults.length !== fanoutPacks.length) {
            slog(`   📦 [${this.indexer.name}] Multi-season fanout filter: ${fanoutResults.length} → ${fanoutPacks.length}`);
          }
          if (fanoutPacks.length > 0) slog(`   📦 [${this.indexer.name}] Found ${fanoutPacks.length} multi-season pack(s) covering S${season}`);
          return fanoutPacks;
        })());
      }

      if (wantPacks && title && episodesInSeason) {
        packTasks.push(runSeriesPackQueries({
          searchFn: (q) => this.search(q, '5000', buildSeriesPackPaginationMaxPages(SEARCH_SWITCHES)),
          title, season, episodesInSeason,
          isTitleMatch: (rt) => nameKeeps(title, rt, year, country, additionalTitles, titleYear),
          searchConfig: SEARCH_SWITCHES,
          logPrefix: this.indexer.name,
        }));
      }

      const packResultsArrays = await Promise.all(packTasks);
      for (const arr of packResultsArrays) results.push(...arr);

      return results;
    } catch (error: any) {
      if (this.missedAnswer(error)) {
        slog(`⏱️  ${this.indexer.name} timed out after ${this.getTimeoutSeconds()}s`);
      } else {
        this.noteFailure(error);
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
   * Standalone pack-query runner (season pack + multi-season fanout +
   * series-pack keyword queries). Used by callers that want pack queries to
   * fire concurrently with episode-method searches rather than inline. Returns
   * the union of all matching packs across the three pack-query types.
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

    const s = season.toString().padStart(2, '0');
    const packTasks: Promise<NZBSearchResult[]>[] = [];

    const includeSeasonPacks = SEARCH_SWITCHES.includeSeasonPacks;
    if (includeSeasonPacks && episodesInSeason) {
      const seasonPackPagination = buildSeasonPackPaginationMaxPages(SEARCH_SWITCHES);
      const packQuery = stripDiacritics(`${title} S${s}`);
      packTasks.push(withSubBuffer(`Season pack: ${named(packQuery)}`, async () => {
        const packResults = await this.search(packQuery, '5000', seasonPackPagination);
        const titleMatched = packResults.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
        const filteredPacks = keptFromSeasonSearch(titleMatched, season, episode, episodesInSeason);
        if (packResults.length !== filteredPacks.length) {
          const keptLinks = new Set(filteredPacks.map(p => p.link));
          const removedPacks = packResults.filter(r => !keptLinks.has(r.link));
          slog(`   📦 [${this.indexer.name}] Season pack filter: ${packResults.length} → ${filteredPacks.length} (removed ${removedPacks.length} mismatches)`);
          removedPacks.forEach(r => slog(`      ✂️  ${named(r.title)}`));
        }
        if (filteredPacks.length > 0) slog(`   📦 [${this.indexer.name}] Found ${filteredPacks.length} season packs and multi-episode files`);
        return filteredPacks;
      }));
    }

    const includeMultiSeasonPacks = SEARCH_SWITCHES.includeMultiSeasonPacks;
    if (season > 1 && includeMultiSeasonPacks) {
      const fanoutPagination = buildSeriesPackPaginationMaxPages(SEARCH_SWITCHES);
      const fanoutQuery = stripDiacritics(`${title} S01`);
      packTasks.push(withSubBuffer(`Multi-season fanout: ${named(fanoutQuery)}`, async () => {
        const fanoutResults = await this.search(fanoutQuery, '5000', fanoutPagination);
        const fanoutMatched = fanoutResults.filter(r => nameKeeps(title, r.title, year, country, additionalTitles, titleYear));
        const fanoutPacks = tagSeasonPack(fanoutMatched, season, episodesInSeason);
        if (fanoutResults.length !== fanoutPacks.length) {
          slog(`   📦 [${this.indexer.name}] Multi-season fanout filter: ${fanoutResults.length} → ${fanoutPacks.length}`);
        }
        if (fanoutPacks.length > 0) slog(`   📦 [${this.indexer.name}] Found ${fanoutPacks.length} multi-season pack(s) covering S${season}`);
        return fanoutPacks;
      }));
    }

    if (episodesInSeason && includeMultiSeasonPacks) {
      packTasks.push(withSubBuffer(`Series-pack keyword queries`, () => runSeriesPackQueries({
        searchFn: (q) => this.search(q, '5000', buildSeriesPackPaginationMaxPages(SEARCH_SWITCHES)),
        title, season, episodesInSeason,
        isTitleMatch: (rt) => nameKeeps(title, rt, year, country, additionalTitles, titleYear),
        searchConfig: SEARCH_SWITCHES,
        logPrefix: this.indexer.name,
      })));
    }

    const arrays = await Promise.all(packTasks);
    return arrays.flat();
  }
}
