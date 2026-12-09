// The search switches: fixed at the defaults they had when they were settings, with no setting, no
// env override and no page. An old config loses them (deletedSettingsMigration.ts). The dead anime title switch
// (skipAnimeTitleResolve) went with them.

export const SEARCH_SWITCHES = Object.freeze({
  /** An episode's search also asks for its season pack ("Title S02"), with one more page of results. */
  includeSeasonPacks: true,
  seasonPackPagination: true,
  seasonPackAdditionalPages: 1,
  /** Series packs: an episode past season 1 also asks for the packs that start at season 1 ("Title S01"), one more page. */
  includeMultiSeasonPacks: true,
  /** No keyword queries ("Title Complete"): the keyword list is empty. */
  seriesPackKeywords: Object.freeze([]) as readonly string[],
  seriesPackPagination: true,
  seriesPackAdditionalPages: 1,
  /** Results with the same download link are listed once. */
  urlDedup: true,
  /** Bare archive parts, NZB containers and par2 files are dropped from the results. */
  junkFilter: true,
  /** A search that found nothing is cached too. */
  cacheEmptyResults: true,
  /** A series name search that finds nothing asks again by absolute episode number ("Title E31"). */
  absoluteEpisodeFallback: true,
  /** Alternate titles are asked only when the main one finds nothing, not at once. */
  parallelAlternateTitleSearch: false,
  /** A show whose TVDB name is not English is asked by its English translation. */
  tvdbPreferEnglishTitle: true,
  /** A name search that finds nothing asks again once per shorter English alias from TVDB. */
  aliasTitleFallback: true,
});

export type SearchSwitches = typeof SEARCH_SWITCHES;
