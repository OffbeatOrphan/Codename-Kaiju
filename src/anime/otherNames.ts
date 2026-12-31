/**
 * An anime's Other names: every name the title lookup's places give it besides its main
 * one, ranked. Kaiju Search asks by the first 3 (a fixed cap, no setting); the rest are only Search Flow's extra proof
 * (a maybe that fits one is sure).
 *
 * The order, the most common first: the English name (TVDB's, else TMDB's, else Cinemeta's: the facts' precedence),
 * then the romaji (the anime names list's title), then the names given most (once by each place, by TMDB once per country that
 * gives it, as for a foreign title), among as many in the order the places give them (TVDB's aliases, TMDB's
 * alternative titles, the anime names list's synonyms), never the shortest first: that took its abbreviations ("OneP", "db s6"),
 * which no release is named by. A name is one spelling: two that differ only in
 * accents, case or punctuation are one ("Sōsō no Frieren", "Soso no Frieren"), the first place that gave it its
 * origin; a spelling of the main name is not another name ("SPY × FAMILY" for "Spy x Family", TVDB's "One Piece
 * (1998)"). Only names in Latin letters of 4 or more count: a release is named in them ("葬送のフリーレン" or "sl" finds
 * nothing a release is named by).
 */

import type { NameFrom, RememberedWay } from '../addon/kaijuSearch.js';

/** A name and the place that gave it. */
export interface OtherName { name: string; from: NameFrom }

/** How Kaiju Search asks by one of a title's other names: as one of the at most 3 it asks (`asked`: from the start
 *  when the title's names are asked at once, else once the main name finds nothing), as a short name of TVDB's asked
 *  only when the name searches found nothing (`short`, "Jimmy Fallon"), or not at all: Search Flow's proof (`proof`). */
export type NameAsk = 'asked' | 'short' | 'proof';

/** One of a title's other names: where it came from and how Kaiju Search asks by it. */
export interface TaggedName extends OtherName { ask: NameAsk }

/**
 * A title's Other names as the Title lookup gives them to Kaiju Search: one ordered
 * list, the asked names first (the most common first), then TVDB's short names, then the names that are only proof,
 * each tagged with where it came from; and beside it the facts about asking by them that are not names.
 */
export interface OtherNames {
  list: TaggedName[];
  /** Whether the asked names are asked from the start, beside the main name (an anime's; a foreign title's TMDB
   *  names), rather than only when the main name finds nothing. */
  atOnce: boolean;
  /** An anime's later season or cour as AniList names it: its entry's romaji and the episode in it, asked in
   *  that numbering ("Sousou no Frieren 2nd Season 05"). */
  anilistSeason?: { name: string; episode: number };
  /** The title has no main name to search by, so it is asked by every ID ingredient it has, at once. `other script`: its
   *  main name is in another script, and it is asked by no name at all. `no name`: its main name is empty, as no place
   *  gave one it can use in time, and the real names Codename: Kaiju already holds for it are still asked: Search
   *  memory's, and an anime's own cour's (not for a `tvdb:` request, whose lookup ends before the anime lists).
   *  `no year`: a film with a TMDB number only that TMDB gives no year: any film of its name would pass for it, so it is
   *  asked by no name at all. */
  nameless?: 'other script' | 'no name' | 'no year';
}

/** A title with no other names, its names asked at once or not. */
export const noOtherNames = (atOnce: boolean): OtherNames => ({ list: [], atOnce });

/** The other names Kaiju Search asks by one way (`ask`), in their order. */
export const namesAsked = (names: OtherNames | undefined, ask: NameAsk): string[] =>
  (names?.list ?? []).filter(n => n.ask === ask).map(n => n.name);

/** Where each other name came from, the first place that gave it, and the name Search memory holds for the show from
 *  where it remembers; the main name is in none. */
export function originsOf(names: OtherNames | undefined, main: string, remembered?: RememberedWay): Record<string, NameFrom> {
  const origins: Record<string, NameFrom> = {};
  for (const n of names?.list ?? []) if (!(n.name in origins)) origins[n.name] = n.from;
  if (remembered && remembered.name !== main) origins[remembered.name] = remembered.from;
  return origins;
}

/**
 * Search memory's name among the names asked: it takes one of the 3 slots of a title whose names are asked at
 * once (an anime, a foreign title), the last one's, even when outside this episode's top 3; the name it pushes out is
 * only Search Flow's proof. The names as they are when it is the main name or asked already, when they are not asked
 * at once (Kaiju Search asks the remembered way on its own then), or when it is a cour's own numbering: the cour's
 * query is asked anyway, and its name is no name of the title's for its season or its number counted straight
 * through ("Part 2 - 15" is the cour's 15th, not absolute 15).
 */
export function withRemembered(names: OtherNames, main: string, way: RememberedWay | undefined): OtherNames {
  if (!way || way.name === main || !names.atOnce || way.numbering === 'own' || namesAsked(names, 'asked').includes(way.name)) return names;
  const asked = names.list.filter(n => n.ask === 'asked');
  const pushedOut = asked.slice(ASKED_OTHER_NAMES - 1).map(n => ({ ...n, ask: 'proof' as const }));
  return {
    ...names,
    list: [...asked.slice(0, ASKED_OTHER_NAMES - 1), { name: way.name, from: way.from, ask: 'asked' },
      ...names.list.filter(n => n.ask === 'short'), ...pushedOut, ...names.list.filter(n => n.ask === 'proof' && n.name !== way.name)],
  };
}

/** The fixed cap on the other names an anime or a foreign title is asked by: no setting. */
export const ASKED_OTHER_NAMES = 3;

/** A name with its accents taken off ("Sōsō no Furīren" → "Soso no Furiren"), as releases spell it. */
const unaccented = (name: string): string => name.normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFC').trim();

/** A name's spelling: lower-case letters and digits, nothing else, `×` read as `x` ("SPY×FAMILY" is "Spy x Family"). */
export const spelling = (name: string): string => unaccented(name).toLowerCase().replace(/×/g, 'x').replace(/[^a-z0-9]/g, '');

/** Whether a name is a spelling of the main name: the same spelling, or that name with a year after it (TVDB's "One
 *  Piece (1998)", a year telling two shows apart that no release puts there). */
const spellsMain = (name: string, main: string): boolean => {
  const n = spelling(name), m = spelling(main);
  return n === m || (n.startsWith(m) && /^(19|20)\d\d$/.test(n.slice(m.length)));
};

/** Whether every letter of a name is Latin, once accents are off (names are searched in Latin letters
 *  only: "Papírový dům" is, "주간 합창" and "Мой ёжик" are not). */
export const inLatinLetters = (name: string): boolean => (unaccented(name).match(/\p{L}/gu) ?? []).every(c => /[a-z]/i.test(c));

/** Whether a release can be named by it: every letter Latin, once accents are off, and 4 or more letters or digits. */
export const isReleaseName = (name: string): boolean => inLatinLetters(name) && spelling(name).length >= 4;

/**
 * Rank an anime's other names. `english`, `romaji` and `more` are what the places gave, each list in its precedence
 * (`english`: TVDB, TMDB, Cinemeta; `more`: every other name of every place). Returns the names asked by (at most
 * `ASKED_OTHER_NAMES`) and the rest, neither holding the main name.
 */
export function rankOtherNames(main: string, english: OtherName[], romaji: OtherName[], more: OtherName[]): { asked: OtherName[]; known: OtherName[] } {
  const usable = (n: OtherName) => !!n.name && isReleaseName(n.name) && !spellsMain(n.name, main);
  const all = [...english, ...romaji, ...more].filter(usable);
  // Each spelling: its first name and origin, and how often it is given: once by each place, by TMDB once per country.
  const first = new Map<string, OtherName>();
  const places = new Map<string, Set<NameFrom>>();
  const given = new Map<string, number>();
  for (const n of all) {
    const key = spelling(n.name);
    if (!first.has(key)) first.set(key, { name: unaccented(n.name), from: n.from });
    const from = places.get(key) ?? places.set(key, new Set()).get(key)!;
    if (n.from === 'tmdb' || !from.has(n.from)) given.set(key, (given.get(key) ?? 0) + 1);
    from.add(n.from);
  }
  const ranked: string[] = [];
  const take = (n: OtherName | undefined) => { if (n) { const key = spelling(n.name); if (!ranked.includes(key)) ranked.push(key); } };
  take(english.find(usable));
  take(romaji.find(usable));
  const rest = [...first.keys()].filter(k => !ranked.includes(k));
  rest.sort((a, b) => given.get(b)! - given.get(a)!); // a stable sort: given as often, the places' order
  ranked.push(...rest);
  const others = ranked.map(k => first.get(k)!);
  return { asked: others.slice(0, ASKED_OTHER_NAMES), known: others.slice(ASKED_OTHER_NAMES) };
}

/**
 * Rank a foreign title's other names: TMDB's original title, then its alternative titles and TVDB's native name (a
 * show's), the most given first (TMDB lists a name once per country that gives it; TVDB's native name is one more
 * giving), the shortest first among as many. The same names count as for an anime (Latin letters, 4 or more; one
 * spelling once). `alternatives` as TMDB lists them, repeats kept. Returns the names asked by (at most
 * `ASKED_OTHER_NAMES`) and the rest, neither holding the main name.
 */
export function rankForeignNames(main: string, original: string | undefined, alternatives: string[], native?: string): { asked: OtherName[]; known: OtherName[] } {
  const given = new Map<string, { name: string; from: NameFrom; times: number }>();
  const give = (name: string, from: NameFrom) => {
    const key = spelling(name);
    const seen = given.get(key) ?? given.set(key, { name: unaccented(name), from, times: 0 }).get(key)!;
    seen.times++;
  };
  for (const name of alternatives.filter(isReleaseName)) give(name, 'tmdb-alternative');
  if (native && isReleaseName(native)) give(native, 'native');
  const ranked: OtherName[] = [];
  const taken = new Set([spelling(main)]);
  const take = (n: OtherName) => { const key = spelling(n.name); if (!taken.has(key)) { taken.add(key); ranked.push(n); } };
  if (original && isReleaseName(original)) take({ name: unaccented(original), from: 'tmdb-original' });
  [...given.values()].sort((a, b) => b.times - a.times || a.name.length - b.name.length)
    .forEach(n => take({ name: n.name, from: n.from }));
  return { asked: ranked.slice(0, ASKED_OTHER_NAMES), known: ranked.slice(ASKED_OTHER_NAMES) };
}
