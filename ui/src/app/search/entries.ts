// What the search box finds. Each page registers its own entries in a file of its
// own named `*.search.ts` anywhere under src/app (for example pages/indexers.search.ts), so a page adds its
// settings and actions without editing a shared list. A file exports `entries` (fixed ones), `useEntries` (a hook, for
// entries that come from the server, such as the indexers you have), or both.

export type SearchGroup = 'Pages' | 'Indexers' | 'Settings' | 'Actions';

/** The order the groups are shown in. */
export const SEARCH_GROUPS: SearchGroup[] = ['Pages', 'Indexers', 'Settings', 'Actions'];

export interface SearchEntry {
  /** Unique across every entry. */
  id: string;
  group: SearchGroup;
  /** What the result says, in the page's own words. */
  label: string;
  /** A short second line: where it is ("Indexers, Advanced") or its state ("Failing"). */
  detail?: string;
  /** Other words that should find it (not shown). */
  words?: string;
  /** The page address it goes to. */
  to: string;
  /**
   * The setting or action to focus there: the value of a `data-search-target` attribute on the page. The first control
   * inside that element (or the element itself) takes focus. Without one, or while the page doesn't show it yet, the
   * page's title takes focus.
   */
  target?: string;
}

export interface SearchSource {
  entries?: SearchEntry[];
  useEntries?: () => SearchEntry[];
}

const files = import.meta.glob<SearchSource>('../**/*.search.ts', { eager: true });
/** Every registering file, in a fixed order, so the hooks below are always called in the same order. */
const sources = Object.keys(files).sort().map((k) => files[k]);
const fixed = sources.flatMap((s) => s.entries ?? []);
const hooks = sources.flatMap((s) => (s.useEntries ? [s.useEntries] : []));

/** Every entry the pages register. */
export function useSearchEntries(): SearchEntry[] {
  // The set of hooks is fixed at build time, so they are called in the same order on every render.
  const live = hooks.flatMap((use) => use());
  return [...fixed, ...live];
}
