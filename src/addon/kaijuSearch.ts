/**
 * Kaiju Search: every indexer is asked by ID and by name at once, and the
 * answers are merged so each Source is listed once.
 *
 * - **By ID**: with every ID the indexer's caps list for the kind of title (a film: IMDb, TMDB, TVDB; a show: IMDb,
 *   TMDB (the show's id, with the season and episode), TVDB), one query per ID. Codename: Kaiju fetches a Newznab indexer's caps itself when it has none saved and
 *   keeps them (`indexerCaps.ts`); an indexer whose caps are still unknown (the fetch failed) is asked by IMDb,
 *   the ID every Newznab indexer has answered by default; one whose caps list no ID for the kind is asked by name only (caps marked
 *   read, `src/config/capsMigration.ts`: an empty list saved before then meant unknown, so it is still asked by IMDb).
 * - **By name**: the title's name and its other names (the searchers' name queries, packs and fallbacks).
 *
 * There is no setting: the per-indexer search methods were removed (an old config loses them,
 * `src/config/deletedSettingsMigration.ts`). No limit handling is added for asking twice.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { IndexerCaps } from '../types.js';
import { indexerContentKey } from './dedup.js';
import { asRead } from '../config/capsMigration.js';
import type { ReleaseSource } from '../play/types.js';
import { originsOf, type OtherNames } from '../anime/otherNames.js';
import { mergeSaidLanguages, type SaidLanguages } from '../utils/languageCodes.js';
import { oldestPubDate } from '../utils/uploadDate.js';

/** A way of asking an indexer: by one of its IDs, or by name (`text`, the searchers' own word for it). */
export type SearchWay = 'imdb' | 'tmdb' | 'tvdb' | 'text';
/** Where a name the search asks by came from: the title's main name, or the place that gave the other name
 *  (`kitsu`: the Kitsu title of the offline anime lists, when the stylized-title rule searched by another;
 *  `tmdb-original`, `tmdb-alternative`: a foreign title's original and alternative titles on TMDB). */
export type NameFrom = 'main' | 'cinemeta' | 'tvdb' | 'tmdb' | 'tmdb-original' | 'tmdb-alternative' | 'kitsu' | 'manami' | 'anilist' | 'native';
/** How an episode was numbered in a name query: in its season (SxxEyy), counted straight through (absolute), by its
 *  air date, or in an anime's own cour or season (`own`, the Anime-Lists offsets). */
export type Numbering = 'season' | 'absolute' | 'date' | 'own';
/**
 * The exact way that found a Source: `id:<kind>` (the ID it was asked by), or
 * `name:<from>` (a film by a name, with where that name came from), `name:<from>:<numbering>` (an episode). An other
 * name's way names the name too, after a space and in double quotes (`name:manami:season "Frieren"`), so each
 * other name of a title counts on its own; the main name's does not (`name:main:season`). A bare `name` is a name
 * query whose way is not known (a result nothing tagged). The search step lines name each, so the log shows,
 * per way, the played Sources only it found.
 */
export type FoundBy = `id:${Exclude<SearchWay, 'text'>}` | NameWay | `${NameWay} "${string}"` | MemoryWay | 'name';
/** A name way without the name: where the name came from, and an episode's numbering. */
type NameWay = `name:${NameFrom}` | `name:${NameFrom}:${Numbering}`;
/** The way Search memory remembered for the show: its name's origin, its numbering and the name itself (the main
 *  name's without it), in place of the name way of that one query, so the log shows what Search memory found. */
export type MemoryWay = `memory:${NameFrom}:${Numbering}` | `memory:${NameFrom}:${Numbering} "${string}"`;

/** The way a show's played Source was found, as Search memory keeps it: the name (the
 *  main one or another), where it came from and the episode's numbering. */
export interface RememberedWay { name: string; from: NameFrom; numbering: Numbering }

/** Whether Search memory's way found a Source. */
export const isMemoryWay = (way: string): boolean => way.startsWith('memory:');

/** Whether a way is by an ID (Search Flow's ID proof). */
export const isIdWay = (way: string): boolean => way.startsWith('id');

/** The way of asking by an ID. */
export const idWay = (way: Exclude<SearchWay, 'text'>): FoundBy => `id:${way}`;

/** The names a title's search asks by: its main name, where each other name came from (the title lookup's), and the
 *  way Search memory holds for the show (`remembered`; `asked` once a query asked it); and the searchers it asked
 *  through (`asking`). */
interface Naming { main: string; origins: Record<string, NameFrom>; remembered?: RememberedWay; asked: boolean; searchers: Answering[] }
const naming = new AsyncLocalStorage<Naming>();

/** A searcher, as Search memory asks it whether its requests were answered. */
interface Answering { allAnswered(): boolean }

/** What a title's search tells Search memory: whether a query asked the remembered way, and whether every
 *  request of the search was answered, so that the way finding nothing is a miss (an indexer that timed out or
 *  failed was not asked at all). */
export interface MemoryAsked { asked: () => boolean; answered: () => boolean }

/** Run a title's search with its names' origins, and the way Search memory holds for it, known to `nameWay` inside it.
 *  `fn` is told whether a query asked the remembered way and whether every request was answered. */
export function withNames<T>(ctx: { title: string; otherNames?: OtherNames; remembered?: RememberedWay }, fn: (memory: MemoryAsked) => T): T {
  const store: Naming = { main: ctx.title, origins: originsOf(ctx.otherNames, ctx.title, ctx.remembered), remembered: ctx.remembered, asked: false, searchers: [] };
  return naming.run(store, () => fn({ asked: () => store.asked, answered: () => store.searchers.every(s => s.allAnswered()) }));
}

/** A searcher this title's search asks through (`withNames`): whether its requests were answered counts for Search
 *  memory's miss. Returns it. */
export function asking<T extends Answering>(searcher: T): T {
  naming.getStore()?.searchers.push(searcher);
  return searcher;
}

/** The way of asking by `name` (and, for an episode, its numbering) in the current title's search: the main name is
 *  `main`, another name is named by where it came from and by itself; a name of unknown origin counts as the
 *  main name's. The way Search memory holds for the show is named `memory:` instead. */
export function nameWay(name: string, numbering?: Numbering): FoundBy {
  const n = naming.getStore();
  const from: NameFrom | undefined = !n || name === n.main ? undefined : n.origins[name];
  const m = n?.remembered;
  if (n && m && numbering && m.numbering === numbering && (m.name === name || numbering === 'own')) {
    n.asked = true;
    return m.from === 'main' ? `memory:main:${numbering}` : `memory:${m.from}:${numbering} "${name}"`;
  }
  const way: NameWay = numbering ? `name:${from ?? 'main'}:${numbering}` : `name:${from ?? 'main'}`;
  return from ? `${way} "${name}"` : way;
}

/** The way of asking by an anime's own cour's name in that cour's numbering (its Manami name; a later season's
 *  AniList name), or Search memory's when it remembered that numbering for the show. */
export function ownCourWay(name: string, from: 'manami' | 'anilist' = 'manami'): FoundBy {
  const n = naming.getStore();
  if (n?.remembered?.numbering === 'own') {
    n.asked = true;
    return `memory:${n.remembered.from}:own "${name}"`;
  }
  return `name:${from}:own "${name}"`;
}

/** Ways in their order on a Source: ID ways first, then name ways, each kept in the order found. */
const idFirst = (ways: FoundBy[]): FoundBy[] => [...ways.filter(isIdWay), ...ways.filter(w => !isIdWay(w))];

const ID_PARAMS: Record<'movie' | 'tv', [string, SearchWay][]> = {
  movie: [['imdbid', 'imdb'], ['tmdbid', 'tmdb'], ['tvdbid', 'tvdb']],
  tv: [['imdbid', 'imdb'], ['tmdbid', 'tmdb'], ['tvdbid', 'tvdb']],
};

/** The ID ways an indexer is asked for a kind of title, from its caps: IMDb when its caps are unknown (never fetched);
 *  none when they were fetched and list no ID for the kind (`available="no"`): it said it cannot search by ID. */
export function idWaysOf(kind: 'movie' | 'tv', saved: IndexerCaps | undefined): SearchWay[] {
  const caps = asRead(saved); // caps saved before they were marked read: an empty list meant unknown
  const params = (kind === 'movie' ? caps?.movieSearchParams : caps?.tvSearchParams)?.map(p => p.toLowerCase());
  if (!params) return ['imdb'];
  return ID_PARAMS[kind].filter(([param]) => params.includes(param)).map(([, way]) => way);
}

/** Every way an indexer is asked: its ID ways, then by name. */
export function waysOf(kind: 'movie' | 'tv', caps: IndexerCaps | undefined): SearchWay[] {
  return [...idWaysOf(kind, caps), 'text'];
}

/** Mark results as found one way (the ID and name searches tag what they return). */
export function foundBy<T extends object>(results: T[], way: FoundBy): (T & { foundBy: FoundBy[] })[] {
  return results.map(r => ({ ...r, foundBy: [way] }));
}

/** Mark results found by a name query (`name`, and an episode's numbering) with that exact way (`nameWay`). */
export const foundByName = <T extends object>(results: T[], name: string, numbering?: Numbering) => foundBy(results, nameWay(name, numbering));

/**
 * Merge the answers of every way: a Source (one indexer's release) found more than once is listed once, at its first
 * place, with every way that found it (`foundBy`, ID ways before name ways). It is known by its NZB link or by its name, size
 * and post date (`indexerContentKey`): an indexer's ID and name searches can hand out different links for one release. A
 * result no way tagged was found by name (a pack or fallback query).
 */
export function mergeFound<T extends { link?: string; title?: string; size?: number; pubDate?: string; indexerName?: string; foundBy?: FoundBy[] } & SaidLanguages>(
  results: T[],
): (T & { foundBy: FoundBy[] } & SaidLanguages)[] {
  const out: (T & { foundBy: FoundBy[] } & SaidLanguages)[] = [];
  const byKey = new Map<string, T & { foundBy: FoundBy[] } & SaidLanguages>();
  for (const r of results) {
    const keys = [indexerContentKey(r), ...(r.link ? [`${r.indexerName ?? ''}\u0000${r.link}`] : [])];
    const ways = r.foundBy ?? ['name'];
    const seen = keys.map(k => byKey.get(k)).find(Boolean);
    if (!seen) {
      const entry = { ...r, ...mergeSaidLanguages(r), foundBy: [...ways] };
      out.push(entry);
      for (const k of keys) byKey.set(k, entry);
      continue;
    }
    for (const k of keys) if (!byKey.has(k)) byKey.set(k, seen);
    for (const w of ways) if (!seen.foundBy.includes(w)) seen.foundBy.push(w);
    seen.foundBy = idFirst(seen.foundBy);
    const pubDate = oldestPubDate(seen.pubDate, r.pubDate);
    if (pubDate !== undefined) seen.pubDate = pubDate;
    Object.assign(seen, mergeSaidLanguages(seen, r));
  }
  return out;
}

// --------------------------------------------------------------------------- Releases

/** A Release's name as it is matched: lower case, with spaces, `.`, `-` and `_` removed. */
export const releaseNameKey = (title: string | undefined): string => (title ?? '').toLowerCase().replace(/[\s._-]+/g, '');

/** Two sizes of one upload: both known and at most 1 % apart (of the larger). */
const sameSize = (a: number | undefined, b: number | undefined): boolean =>
  !!a && !!b && a > 0 && b > 0 && Math.abs(a - b) <= 0.01 * Math.max(a, b);

/**
 * Merge the indexers' Sources into Releases: Sources on different indexers with the same cleaned-up
 * name (`releaseNameKey`) and a size within 1 % are one upload. A Release is listed at its first Source's place, with
 * that Source's fields (its link, indexer and size), the oldest valid upload date across its Sources (`pubDate`),
 * every way that found any of its Sources (`foundBy`), and its Sources in order (`sources`, one per indexer: two
 * uploads of one name on the same indexer are two Releases). Its size is compared with the first Source's. Every
 * Release has `sources`, one when a single indexer has it.
 */
export function mergeReleases<T extends { title?: string; size?: number; indexerName?: string; pubDate?: string; foundBy?: FoundBy[] } & SaidLanguages>(
  sources: T[],
): (T & { sources: T[] } & SaidLanguages)[] {
  const out: (T & { sources: T[] } & SaidLanguages)[] = [];
  const byName = new Map<string, (T & { sources: T[] } & SaidLanguages)[]>();
  for (const s of sources) {
    const { sources: _ignored, ...source } = s as T & { sources?: unknown };
    const key = releaseNameKey(s.title);
    const named = byName.get(key) ?? [];
    const release = named.find(r => sameSize(r.size, s.size) && !r.sources.some(o => (o.indexerName ?? '') === (s.indexerName ?? '')));
    if (release) {
      release.sources.push(source as T);
      for (const w of s.foundBy ?? []) if (!release.foundBy?.includes(w)) release.foundBy = [...(release.foundBy ?? []), w];
      if (release.foundBy) release.foundBy = idFirst(release.foundBy);
      const pubDate = oldestPubDate(release.pubDate, source.pubDate);
      if (pubDate !== undefined) release.pubDate = pubDate;
      Object.assign(release, mergeSaidLanguages(release, s));
      continue;
    }
    const fresh = { ...(source as T), ...mergeSaidLanguages(s), sources: [source as T] };
    named.push(fresh);
    byName.set(key, named);
    out.push(fresh);
  }
  return out;
}

// --------------------------------------------------------------------------- the dev switch's search lines

/** One indexer as a search asked it: its name, the IDs it was asked by (none when it was asked by name only), and
 *  `byName` false when it was asked by no name at all (a title with no Latin name, or none in time and none held). */
export interface AskedIndexer { source: string; ids: SearchWay[]; byName?: false }

type Marked = { title: string; size?: number; flow: 'sure' | 'maybe'; flowWhy: string; proof?: string; indexerName?: string; foundBy?: FoundBy[] };

/** A result as its search line names it, with its size when known (the log tells Releases apart by
 *  name and size); a sure one extra proof made sure says which proof. */
const entry = (r: Marked) => ({ release: r.title, ...(r.size ? { size: r.size } : {}), flow: r.flow, ...(r.proof ? { proof: r.proof } : {}), why: r.flowWhy });

/**
 * Write a `search` step line per indexer and exact way (dev switch only; the caller checks it): the way
 * (`id:imdb`, `name:main:season`, ...; FoundBy), what it was asked (`asked`: the ID, or `name`), how many results came
 * back that way (`count`), how many stayed (`kept`; `flow_sure`, `flow_maybe`: Search Flow's marks, not what the list
 * keeps) and each result with its Search Flow mark and why (`results`; a kept one with its size). One line per ID asked, even when it found nothing, and one per name way that
 * found something. What the indexer's name filter dropped (`droppedBy`) goes on a plain `name` line, as which name's
 * query brought it is not known; that line is written too when no name way found anything, so an indexer asked by
 * name always has one. `marked` is the search's merged results marked by Search Flow. Names and numbers only: no URL
 * or key.
 */
export function logSearchLines(
  log: (fields: Record<string, unknown>) => void,
  asked: AskedIndexer[], marked: Marked[], dropped: Map<string, Map<string, string>>,
): void {
  for (const { source, ids, byName } of asked) {
    const mine = marked.filter(r => r.indexerName === source);
    const waysOfR = (r: Marked): FoundBy[] => (r.foundBy?.length ? r.foundBy : ['name']);
    for (const id of ids) {
      if (id === 'text') continue;
      const way = idWay(id);
      line(log, source, way, [id], mine.filter(r => waysOfR(r).includes(way)), new Map());
    }
    const named = [...new Set(mine.flatMap(waysOfR).filter(w => !isIdWay(w) && w !== 'name'))];
    for (const way of named) line(log, source, way, ['name'], mine.filter(r => waysOfR(r).includes(way)), new Map());
    const plain = mine.filter(r => waysOfR(r).includes('name'));
    const keptAny = new Set(mine.map(r => r.title)); // a release one query dropped and another kept stayed
    const drops = new Map([...(dropped.get(source) ?? [])].filter(([release]) => !keptAny.has(release)));
    if (plain.length > 0 || drops.size > 0 || (named.length === 0 && byName !== false)) line(log, source, 'name', ['name'], plain, drops);
  }
}

function line(log: (fields: Record<string, unknown>) => void, source: string, way: FoundBy, asked: string[], kept: Marked[], dropped: Map<string, string>): void {
  const keptNames = new Set(kept.map(r => r.title));
  const gone = [...dropped].filter(([release]) => !keptNames.has(release)).map(([release, why]) => ({ release, flow: 'dropped', why }));
  // Search Flow's marks of what this way found (`flow_`), not what the list keeps of them (listRule.ts): a sure
  // Source here can be dead or hidden, and the backups asked for "no sure Source".
  log({
    source, way, asked, count: kept.length + gone.length, kept: kept.length,
    flow_sure: kept.filter(r => r.flow === 'sure').length, flow_maybe: kept.filter(r => r.flow === 'maybe').length,
    results: [...kept.map(entry), ...gone],
  });
}

/** Write a `search` line when the strict rule alone would have left nothing: the search kept Sources and the strict
 *  rule passes none of them (a Source extra proof made sure is not the strict rule's; dev switch only, the
 *  caller checks it). `sure` counts the Sources extra proof made sure. */
export function logStrictAlone(log: (fields: Record<string, unknown>) => void, marked: Marked[]): void {
  if (marked.length === 0 || marked.some(r => r.flow === 'sure' && !r.proof)) return;
  const sure = marked.filter(r => r.flow === 'sure').length;
  log({ strict_alone: 'nothing', kept: marked.length, sure, maybe: marked.length - sure });
}

/** A Release's Sources as the play side knows them (play/types.ts ReleaseSource); undefined without `sources`. */
export function releaseSourcesOf(r: { sources?: { link: string; title: string; indexerName?: string; size?: number }[] }): ReleaseSource[] | undefined {
  return r.sources?.map(s => ({ nzbUrl: s.link, title: s.title, indexerName: s.indexerName ?? '', size: s.size }));
}
