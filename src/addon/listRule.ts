/**
 * What the list keeps: one fixed order, asked by every
 * place that needs it. The full list, the list served again from the saved search, the early list (Kaiju Search's
 * list deadline), the backup indexers' test, the late Sources and setup's Poke the Beast all ask this module;
 * Kaiju Search holds no rule of its own.
 *
 * The order: every Source tagged with its origin, dedup and pre-filter (the remake filter), Search Flow's marks (sure or
 * maybe, with why), dead marks (the Source memory's), the viewer's filters and sort (the answers of the Biome asked through, or its Results
 * settings while its questions are not answered), then the Hunt's candidates.
 */

import { logStep } from '../utils/stepTiming.js';
import { deduplicateAndPreFilter, applyUserFilters, neverPlayed } from './resultProcessor.js';
import { markSources, flowTitleOf, oddNameQuery, type FlowTitle } from '../parsers/searchFlow.js';
import { TITLE_LOOKUP_CAP_MS, sharedNameLookup, lookUpOdd, within, type NameAnswer, type NameLookup } from '../lookups/nameLookup.js';
import { config } from '../config/index.js';
import { resultsSettingsFor } from '../config/deviceProfiles.js';
import type { FilterConfig } from '../types.js';
import { releaseSourcesOf } from './kaijuSearch.js';
import { candidatesOf } from './streamBuilder.js';
import { recall } from '../play/sourceMemory.js';
import { titleToOrder } from '../play/biomeHunt.js';
import { makePlayContext, type PlayContext } from '../play/playContext.js';
import type { RegenerationCandidate } from '../play/types.js';
import type { ResolvedTitleInfo } from './titleResolver.js';
import type { SearchContext } from './searchOrchestrator.js';
import { named } from '../utils/appLog.js';

/** The title's facts the list's order reads: its Search Flow title, and the remake filter's. */
export interface ListFacts {
  flow: FlowTitle;
  hasRemake?: boolean;
  episodeName?: string;
  year?: string;
  titleYear?: string;
  /** Original language of the title (ISO 639-1, e.g. 'en', 'fr', 'ja'), when known. */
  originalLanguage?: string;
}

/** What the list keeps of a title's Releases (Kaiju Search's answer, or part of it), for one play context. */
export interface ListRule {
  /** The Releases the list keeps, in its order. `logged`: the list's own pass, with its step lines and logs. */
  keeps(found: any[], opts?: { logged?: boolean }): any[];
  /** Whether the list would keep a sure Source of these: the early list's test and the backup indexers'. */
  holdsSure(found: any[]): boolean;
  /** How many of these the Biome's answers alone leave out, as never to be played: when the list keeps nothing, it says so
   *  in words. 0 for a Biome without answers. */
  leftOut(found: any[]): number;
  /** The Hunt's candidates of what the list keeps. */
  candidates(found: any[]): RegenerationCandidate[];
  /** Look up the odd names among these Releases (the name lookup), waiting at most `capMs` for the answers;
   *  what the list keeps reads them. A later answer is still read by the list's later passes (late Sources). Nothing
   *  when odd names are looked up at play (`PlayConfig.oddNamesLookedUp`). */
  lookUp(found: any[], capMs?: number): Promise<void>;
}

/** A title's facts as its search keeps them: what the list's order reads (`ListFacts`), and what the list's
 *  Streams and play context read. */
export type TitleFacts = ListFacts & {
  episodesInSeason?: number; episodeAired?: string; runtime?: number;
  /** The title's length on TMDB in seconds: a film's, or the episode's own; TMDB's only, beside `runtime`
   *  (any source's, for the bitrate). The play context carries it as its `length`. */
  tmdbLength?: number;
};

/** A title's facts from its title lookup and its search context: its Search Flow title, the remake filter's, and
 *  what the list's Streams read. */
export function titleFactsOf(
  titleInfo: Pick<ResolvedTitleInfo, 'hasRemake' | 'episodeName' | 'year' | 'titleYear' | 'episodesInSeason' | 'episodeAired' | 'runtime' | 'tmdbLength' | 'originalLanguage'>,
  searchCtx: SearchContext,
): TitleFacts {
  return {
    flow: flowTitleOf(searchCtx),
    hasRemake: titleInfo.hasRemake, episodeName: titleInfo.episodeName, year: titleInfo.year, titleYear: titleInfo.titleYear,
    episodesInSeason: titleInfo.episodesInSeason, episodeAired: titleInfo.episodeAired, runtime: titleInfo.runtime,
    ...(titleInfo.tmdbLength ? { tmdbLength: titleInfo.tmdbLength } : {}),
    ...(titleInfo.originalLanguage ? { originalLanguage: titleInfo.originalLanguage } : {}),
  };
}

/** The title asked for, as its play context names it: whose list it is (`manifestKey`), the title, and for an episode its
 *  show (Search memory's, `showOf`). */
export interface AskedTitle { manifestKey: string; type: string; imdbId: string; season?: number; episode?: number; show?: string }

/** The list's rule for a title, with what it was made of: the title's facts and its play context (whose dead marks
 *  count; the list's Regeneration group keeps it, every play of the list reads it). */
export interface TitleRule { facts: TitleFacts; play: PlayContext; rule: ListRule }

/** The list's rule for a title: the one maker the list path, Poke the Beast and the tests share. `names`: the name lookup (a
 *  test's stand-in; the services' by default). */
export function listRuleForTitle(asked: AskedTitle, facts: TitleFacts, { names = sharedNameLookup }: { names?: NameLookup } = {}): TitleRule {
  const play = makePlayContext({
    manifestKey: asked.manifestKey, type: asked.type, imdbId: asked.imdbId, season: asked.season, episode: asked.episode,
    aired: facts.episodeAired, episodesInSeason: facts.episodesInSeason, flow: facts.flow, show: asked.show, length: facts.tmdbLength,
    runtime: facts.runtime, originalLanguage: facts.originalLanguage,
  });
  return { facts, play, rule: listRule(facts, play, asked.imdbId, names, () => resultsSettingsFor(asked.manifestKey)) };
}

/** The list's rule for a title's facts and a play context (whose dead marks count), filtered and sorted by the asking
 *  Device profile's Biome answers, or its three old settings when unanswered (`settings`, read at each use, so a save counts at once). */
function listRule(facts: ListFacts, play: PlayContext, imdbId: string, names: NameLookup, settings: () => FilterConfig): ListRule {
  // The name lookup's answers for this list's odd names, by release name.
  const answers = new Map<string, NameAnswer>();
  const mark = (sources: any[]) => markSources(sources, facts.flow, release => answers.get(release));
  const lookUp = async (found: any[], capMs = TITLE_LOOKUP_CAP_MS): Promise<void> => {
    // Looked up at play (the Playback setting): the list goes out at once, every odd name unsure; the Hunt looks them up
    if (config.play?.oddNamesLookedUp === 'at-play') return;
    const waits = mark(found).filter(r => r.nameCheck === 'unsure' && !answers.has(r.title) && oddNameQuery(r.title, facts.flow))
      .map(r => lookUpOdd(r.title, facts.flow, imdbId, { names }).then(answer => { answers.set(r.title, answer); }));
    if (waits.length > 0) await within(Promise.all(waits).then(() => undefined), capMs, undefined);
  };
  /** The Releases a list may hold before the viewer's own filters: the title's, none dead. */
  const alive = (found: any[], logged: boolean) => {
    // Tag each Source with its origin (searchers don't emit it natively).
    const tagged = found.map(r => (r.origin ? r : { ...r, origin: 'indexer' }));
    const deduped = deduplicateAndPreFilter(tagged, facts.hasRemake, facts.episodeName, facts.year, facts.titleYear);
    // Search Flow's marks; an odd name the name lookup says is another title's leaves the list, with why
    const another = (r: any) => r.nameCheck === 'another';
    const marked = mark(deduped.results), markedPacks = mark(deduped.deprioritizedPacks);
    const main = marked.filter(r => !another(r)), packs = markedPacks.filter(r => !another(r));
    const dropped = [...marked, ...markedPacks].filter(another);
    if (dropped.length > 0 && logged) {
      console.log(`🚫 Dropped ${dropped.length} Source(s) whose name is another title's (${main.length + packs.length} remaining)`);
      for (const r of dropped) console.log(`   ✂️  "${named(r.title)}" [${r.indexerName || r.origin}]: ${named(r.flowWhy)}`);
    }
    // Dead marks on both the main Sources and the deprioritized packs: yearless season packs of remade shows take the
    // deprioritized path (applyRemakeFilter) and would otherwise bypass them.
    const filterStart = performance.now();
    return { live: withoutDead(main, play, logged), livePacks: withoutDead(packs, play, logged), asked: main.length + packs.length, filterStart };
  };
  const keeps = (found: any[], { logged = false } = {}): any[] => {
    const { live, livePacks, asked, filterStart } = alive(found, logged);
    const timings = { sortMs: 0 };
    const kept = applyUserFilters(live, livePacks, {
      ...(logged ? { timings } : { quiet: true }),
      filters: settings(),
      ...titleToOrder(play),
    });
    if (logged) {
      // Step lines: the filters (dead marks and the user's filters) and the sort, apart.
      logStep({ step: 'list_filter', ms: performance.now() - filterStart - timings.sortMs, results: asked, kept: kept.length });
      logStep({ step: 'list_sort', ms: timings.sortMs });
    }
    return kept;
  };
  return {
    keeps,
    holdsSure: found => keeps(found).some(s => s.flow === 'sure'),
    leftOut: found => {
      const filters = settings();
      if (!filters.picks) return 0;
      const { live, livePacks } = alive(found, false);
      return neverPlayed([...live, ...livePacks], { picks: filters.picks, title: titleToOrder(play) });
    },
    candidates: found => candidatesOf(keeps(found)),
    lookUp,
  };
}

/** The Releases none of whose Sources carries the Release's dead mark, for this play context. */
function withoutDead(releases: any[], play: PlayContext, logged: boolean): any[] {
  const removed: { title: string; indexer: string }[] = [];
  const live = releases.filter(r => {
    const dead = recall({ nzbUrl: r.link, title: r.title, sources: releaseSourcesOf(r) }, play).dead !== undefined;
    if (dead) removed.push({ title: r.title, indexer: r.indexerName || r.origin });
    return !dead;
  });
  if (removed.length > 0 && logged) {
    console.log(`🚫 Filtered ${removed.length} dead NZB(s) from the Sources (${live.length} remaining)`);
    for (const { title, indexer } of removed) console.log(`   ✂️  "${named(title)}" [${indexer}]`);
  }
  return live;
}
