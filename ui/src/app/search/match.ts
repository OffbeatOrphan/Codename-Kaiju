// Which entries a query finds, and in what order. Every word typed must appear in the entry's label, detail,
// other words or group name. An empty query lists all the pages and actions; a query shows at most MAX_RESULTS. Results come grouped in SEARCH_GROUPS order;
// within a group, labels that start with the query come first, then the pages' own order.
import { SEARCH_GROUPS, type SearchEntry, type SearchGroup } from './entries';

export const MAX_RESULTS = 12;

export function findEntries(entries: SearchEntry[], query: string): { group: SearchGroup; entries: SearchEntry[] }[] {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const hit = words.length
    ? entries.filter((e) => {
        const hay = `${e.label} ${e.detail ?? ''} ${e.words ?? ''} ${e.group}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
    : entries.filter((e) => e.group === 'Pages' || e.group === 'Actions');
  const starts = (e: SearchEntry) => (q && e.label.toLowerCase().startsWith(q) ? 0 : 1);
  // An empty box lists every page and action.
  let left = words.length ? MAX_RESULTS : Infinity;
  const out: { group: SearchGroup; entries: SearchEntry[] }[] = [];
  for (const group of SEARCH_GROUPS) {
    const inGroup = hit
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.group === group)
      .sort((a, b) => starts(a.e) - starts(b.e) || a.i - b.i)
      .slice(0, left)
      .map(({ e }) => e);
    left -= inGroup.length;
    if (inGroup.length) out.push({ group, entries: inGroup });
  }
  return out;
}
