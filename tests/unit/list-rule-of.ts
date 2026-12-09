// The list's rule for a test's search context: Kaiju Search always asks the list's rule, so a test that calls it
// directly hands it the one the list path would, made by the same maker (`listRuleForTitle`, `titleFactsOf`), for a
// viewer's play of the title. The search context stands in for the title lookup: a title with no known remake and no
// episode name.
import { listRuleForTitle, titleFactsOf, type ListRule } from '../../src/addon/listRule.ts';
import type { SearchContext } from '../../src/addon/searchOrchestrator.ts';

export function listRuleOf(ctx: SearchContext): ListRule {
  const titleInfo = { year: ctx.year, titleYear: ctx.titleYear, episodesInSeason: ctx.episodesInSeason, episodeAired: ctx.episodeAired };
  return listRuleForTitle({ manifestKey: 'unit-test', type: ctx.type, imdbId: ctx.imdbId, season: ctx.season, episode: ctx.episode },
    titleFactsOf(titleInfo, ctx)).rule;
}

/** A search context with its list rule, as Kaiju Search's two arguments: `indexerSearch(...withListRule({ ... }))`. */
export const withListRule = (ctx: SearchContext): [SearchContext, ListRule] => [ctx, listRuleOf(ctx)];
