/**
 * What the list keeps: one fixed order, asked by every
 * place that needs it. The full list, the list served again from the saved search, the early list (Kaiju Search's
 * list deadline), the backup indexers' test, the late Sources and setup's Try it all ask this module;
 * Kaiju Search holds no rule of its own.
 *
 * The order: every Source tagged with its origin, dedup and pre-filter (the remake filter), Search Flow's marks (sure or
 * maybe, with why), dead marks (the Source memory's), the viewer's filters and sort (the Results settings), then the
 * Hunt's candidates.
 */

import { logStep } from '../utils/stepTiming.js';
import { deduplicateAndPreFilter, applyUserFilters } from './resultProcessor.js';
import { markSources, flowTitleOf, type FlowTitle } from '../parsers/searchFlow.js';
import { releaseSourcesOf } from './kaijuSearch.js';
import { candidatesOf } from './streamBuilder.js';
import { recall } from '../play/sourceMemory.js';
import { makePlayContext, type PlayContext } from '../play/playContext.js';
import type { RegenerationCandidate } from '../play/types.js';
import type { ResolvedTitleInfo } from './titleResolver.js';
import type { SearchContext } from './searchOrchestrator.js';

/** The title's facts the list's order reads: its Search Flow title, and the remake filter's. */
export interface ListFacts {
  flow: FlowTitle;
  hasRemake?: boolean;
  episodeName?: string;
  year?: string;
  titleYear?: string;
}

/** What the list keeps of a title's Releases (Kaiju Search's answer, or part of it), for one play context. */
export interface ListRule {
  /** The Releases the list keeps, in its order. `logged`: the list's own pass, with its step lines and logs. */
  keeps(found: any[], opts?: { logged?: boolean }): any[];
  /** Whether the list would keep a sure Source of these: the early list's test and the backup indexers'. */
  holdsSure(found: any[]): boolean;
  /** The Hunt's candidates of what the list keeps. */
  candidates(found: any[]): RegenerationCandidate[];
}

/** A title's facts as its search keeps them: what the list's order reads (`ListFacts`), and what the list's
 *  Streams and play context read. */
export type TitleFacts = ListFacts & { episodesInSeason?: number; episodeAired?: string; runtime?: number };

/** A title's facts from its title lookup and its search context: its Search Flow title, the remake filter's, and
 *  what the list's Streams read. */
export function titleFactsOf(
  titleInfo: Pick<ResolvedTitleInfo, 'hasRemake' | 'episodeName' | 'year' | 'titleYear' | 'episodesInSeason' | 'episodeAired' | 'runtime'>,
  searchCtx: SearchContext,
): TitleFacts {
  return {
    flow: flowTitleOf(searchCtx),
    hasRemake: titleInfo.hasRemake, episodeName: titleInfo.episodeName, year: titleInfo.year, titleYear: titleInfo.titleYear,
    episodesInSeason: titleInfo.episodesInSeason, episodeAired: titleInfo.episodeAired, runtime: titleInfo.runtime,
  };
}

/** The title asked for, as its play context names it: whose list it is (`manifestKey`), the title, and for an episode its
 *  show (Search memory's, `showOf`). */
export interface AskedTitle { manifestKey: string; type: string; imdbId: string; season?: number; episode?: number; show?: string }

/** The list's rule for a title, with what it was made of: the title's facts and its play context (whose dead marks
 *  count; the list's Regeneration group keeps it, every play of the list reads it). */
export interface TitleRule { facts: TitleFacts; play: PlayContext; rule: ListRule }

/** The list's rule for a title: the one maker the list path, Try it and the tests share. */
export function listRuleForTitle(asked: AskedTitle, facts: TitleFacts): TitleRule {
  const play = makePlayContext({
    manifestKey: asked.manifestKey, type: asked.type, imdbId: asked.imdbId, season: asked.season, episode: asked.episode,
    aired: facts.episodeAired, episodesInSeason: facts.episodesInSeason, flow: facts.flow, show: asked.show,
  });
  return { facts, play, rule: listRule(facts, play) };
}

/** The list's rule for a title's facts and a play context (whose dead marks count). */
function listRule(facts: ListFacts, play: PlayContext): ListRule {
  const keeps = (found: any[], { logged = false } = {}): any[] => {
    // Tag each Source with its origin (searchers don't emit it natively).
    const tagged = found.map(r => (r.origin ? r : { ...r, origin: 'indexer' }));
    const deduped = deduplicateAndPreFilter(tagged, facts.hasRemake, facts.episodeName, facts.year, facts.titleYear);
    const main = markSources(deduped.results, facts.flow), packs = markSources(deduped.deprioritizedPacks, facts.flow);
    // Dead marks on both the main Sources and the deprioritized packs: yearless season packs of remade shows take the
    // deprioritized path (applyRemakeFilter) and would otherwise bypass them.
    const filterStart = performance.now();
    const timings = { sortMs: 0 };
    const live = withoutDead(main, play, logged), livePacks = withoutDead(packs, play, logged);
    const kept = applyUserFilters(live, livePacks, logged ? { timings } : { quiet: true });
    if (logged) {
      // Step lines: the filters (dead marks and the user's filters) and the sort, apart.
      logStep({ step: 'list_filter', ms: performance.now() - filterStart - timings.sortMs, results: main.length + packs.length, kept: kept.length });
      logStep({ step: 'list_sort', ms: timings.sortMs });
    }
    return kept;
  };
  return {
    keeps,
    holdsSure: found => keeps(found).some(s => s.flow === 'sure'),
    candidates: found => candidatesOf(keeps(found)),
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
    for (const { title, indexer } of removed) console.log(`   ✂️  "${title}" [${indexer}]`);
  }
  return live;
}
