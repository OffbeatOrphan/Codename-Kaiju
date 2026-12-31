/**
 * Search Flow: what a title's list keeps and how sure each Source is.
 *
 * - The loose rule, the inherited `isTextSearchMatch`, decides what stays: the searchers drop what neither it nor the
 *   strict rule fits (`nameKeeps`), so a release the strict rule passes is never dropped.
 * - The strict rule only sorts, never removes: a Source that passes it is **sure**, one only the loose rule keeps is **maybe**.
 *   Results found by ID (which no name rule drops) are marked the same way.
 * - the Play entry's Walk tries sure Sources before maybe ones (`sureFirst`, run by `playEntryFromCandidates`).
 *
 * The strict rule is tested on a shared table of real release names, `tests/fixtures/release-names/table.tsv`, so the
 * rule and the table cannot drift apart: change both or neither.
 */

import { keptByName } from '../utils/keptByName.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isTextSearchMatch } from './titleMatching.js';
import { plain, spellings, isLeftoverOnly } from './nameFold.js';
import { absoluteOf } from '../anime/animeNumbering.js';
import { namesAsked, originsOf, type OtherNames } from '../anime/otherNames.js';
import { isMemoryWay, type RememberedWay, type NameFrom, type Numbering } from '../addon/kaijuSearch.js';
import type { NameAnswer } from '../lookups/nameLookup.js';

/** A title as Search Flow judges a release against it. */
export interface FlowTitle {
  type: 'movie' | 'series';
  /** The title's name (a film's, or an episode's show). */
  name: string;
  /** Its other names (alternate, foreign, anime), tried when the name does not fit. */
  otherNames?: string[];
  /** A film's year (YYYY). For a show, its first year, which only the loose rule reads. */
  year?: string;
  season?: number;
  episode?: number;
  /** An episode's air date (YYYY-MM-DD): a daily show is known by it. */
  aired?: string;
  /** The loose rule's extras: the title's country (a country tag in a release) and a year in its TVDB name. */
  country?: string;
  titleYear?: string;
  /** Other TMDB/TVDB names of the title the search does not ask by (TVDB's aliases, TMDB's alternative titles): a
   *  maybe that fits one is sure (extra proof). */
  knownNames?: string[];
  /** An anime episode's numbers, each with the names it goes with: its number counted straight through with the
   *  title's names, its own cour's with that cour's name. A release whose name is followed by its number is kept, and
   *  sure (extra proof) unless the number was `counted` from the seasons before it rather than TVDB's own, or
   *  the name is a subtitle name of the title (`isSubtitleName`). */
  numbers?: FlowNumber[];
  /** Where each other name came from (the title lookup's Other names): Search memory keeps it with the name. */
  origins?: Record<string, NameFrom>;
  /** The way Search memory holds for the show, as this search asks it: its name and numbering, and for a way by
   *  number the number asked (`episode`; `counted` when not TVDB's own). Its finds are sure unless their name says
   *  another season or episode, the remembered name one of the title's names for that. */
  remembered?: { name: string; numbering: Numbering; episode?: number; counted?: true };
}

/** An anime episode's number in one numbering, with the names a release puts before it (`FlowTitle.numbers`). */
export interface FlowNumber { names: string[]; episode: number; numbering?: 'absolute' | 'own'; counted?: true }

/** How sure a Source in the list is, and why. */
export interface FlowMark {
  flow: 'sure' | 'maybe';
  why: string;
}

/** Search Flow's answer for one release: kept and sure, kept and maybe, or dropped, with the reason. */
export type FlowVerdict = FlowMark | { flow: 'dropped'; why: string };

// --------------------------------------------------------------------------- the strict rule

/** A plain spelling's words. */
const split = (spelling: string): string[] => spelling.match(/[a-z0-9]+/g) ?? [];

/** A name as lower-case words (its first spelling, ./nameFold.ts): mis-decoded text repaired, special letters
 *  plain, accents, apostrophes and punctuation gone, `&` read as `and`. */
function words(text: string): string[] {
  return split(plain(text));
}

/** What stands before each of `words(text)`: the punctuation and spaces since the word before it. */
function gaps(text: string): string[] {
  const s = plain(text);
  let end = 0;
  return [...s.matchAll(/[a-z0-9]+/g)].map(m => {
    const gap = s.slice(end, m.index);
    end = m.index! + m[0].length;
    return gap;
  });
}

/** Whether the words `needle` appear in `hay` one after another. */
function holds(hay: string[], needle: string[]): boolean {
  const n = needle.length;
  if (n === 0) return false;
  for (let i = 0; i + n <= hay.length; i++) if (needle.every((w, k) => hay[i + k] === w)) return true;
  return false;
}

/** Python's re.fullmatch: the whole of `s` matched (each pattern below is anchored). */
const full = (re: RegExp, s: string | undefined): RegExpExecArray | null => (s === undefined ? null : re.exec(s));
const EPISODES = /^s(\d{1,3})((?:e\d{1,4})+)$/; // S01E02, S01E01E02
const SEASON_THEN = /^s(\d{1,3})()$/; // S01 of S01.E02
const EPISODE = /^e\d{1,4}$/;
const CROSS = /^(\d{1,2})x(\d{1,3})$/; // 1x02
const SEASON = /^s(\d{1,3})$/;
const NO_E = /^s(?!(?:19|20)\d\d$)(\d\d)(\d{2,3})$/; // S0407, S01071; S2024 is a year
const YEAR = /^(19|20)\d\d$/;
const MARKER = /^(?:s\d{1,3}(e\d{1,4})*|\d{1,2}x\d{1,3}|season)$/;
const TVDB_NUMBER = /^\d{5,}$/;
const VIDEO_TAG = /^(?:\d{3,4}p|4k)$/; // a resolution between a film's name and its year
const isDigits = (s: string | undefined) => s !== undefined && /^\d+$/.test(s);

/** The episode spans ([season, lo, hi]) and season spans ([lo, hi]) a release name names: S01E02, S01E01E02,
 *  S01E01-E03, S01.E02 and 1x02; a season pack's S01, S01-S03 or "Season 1". One written with no E (S0407 is S04E07,
 *  S01071 is S01E71) counts only in a name that holds none of these, as in the Yamata Reactor
 *  (`numbered_episodes`, names.rs). Ranges are stored by their two ends rather than expanded into individual numbers. */
function markers(tokens: string[]): { episodes: [number, number, number][]; seasons: [number, number][] } {
  const episodes: [number, number, number][] = [];
  const seasons: [number, number][] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const m = full(EPISODES, t) ?? (full(EPISODE, tokens[i + 1]) ? full(SEASON_THEN, t) : null);
    if (m) { // S01E02, S01E01E02, or S01.E02 (the season and the episode as two words)
      const season = Number(m[1]);
      let nums = [...m[2].matchAll(/e(\d+)/g)].map(x => Number(x[1]));
      let j = i + 1;
      if (nums.length === 0) { nums = [Number(tokens[i + 1].slice(1))]; j = i + 2; } // S01.E02: the episode is the next word
      const chain = nums.length;
      while (j < tokens.length && full(EPISODE, tokens[j])) { nums.push(Number(tokens[j].slice(1))); j++; } // S01E01-E03
      if (nums.length > chain) {
        let lo = nums[0], hi = nums[0];
        for (const n of nums) { if (n < lo) lo = n; if (n > hi) hi = n; }
        episodes.push([season, lo, hi]);
      } else {
        for (const n of nums) episodes.push([season, n, n]); // a chain names only its own: S01E01E03 is not S01E02
      }
      i = j - 1;
      continue;
    }
    const x = full(CROSS, t);
    if (x) { const e = Number(x[2]); episodes.push([Number(x[1]), e, e]); continue; }
    const s = full(SEASON, t);
    if (s) {
      const start = Number(s[1]);
      const endMatch = full(SEASON, tokens[i + 1]); // S01-S03
      const end = endMatch ? Number(endMatch[1]) : start;
      if (end >= start) seasons.push([start, end]);
    } else if (t === 'season' && isDigits(tokens[i + 1])) {
      const n = Number(tokens[i + 1]);
      seasons.push([n, n]);
    }
  }
  if (episodes.length === 0 && seasons.length === 0) for (const t of tokens) {
    const m = full(NO_E, t);
    if (m) { const e = Number(m[2]); episodes.push([Number(m[1]), e, e]); }
  }
  return { episodes, seasons };
}

/** Whether any episode span covers `season` and `episode`. */
const hasEpisode = (episodes: [number, number, number][], season: number, episode: number): boolean =>
  episodes.some(([s, lo, hi]) => s === season && episode >= lo && episode <= hi);

/** How many episodes of the season a release names, when they are several and the asked one is among them: 3 for
 *  `S04E28E29E30` and `S04E28-E30` as S04E29; undefined for any other. The Play-time check still refuses a video file
 *  named `S04E28-E30` for S04E29 (the Yamata Reactor's episode picker reads only a range's two ends), but the file in the
 *  NZB may be named another way. */
export function episodesInRun(release: string, season: number, episode: number): number | undefined {
  const spans = markers(words(release)).episodes
    .filter(([s]) => s === season)
    .map(([, lo, hi]): [number, number] => [lo, hi])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!spans.some(([lo, hi]) => episode >= lo && episode <= hi)) return undefined;
  let count = 0;
  let [curLo, curHi] = spans[0];
  for (let i = 1; i < spans.length; i++) {
    const [lo, hi] = spans[i];
    if (lo > curHi + 1) { count += curHi - curLo + 1; curLo = lo; curHi = hi; }
    else if (hi > curHi) curHi = hi;
  }
  count += curHi - curLo + 1;
  return count > 1 ? count : undefined;
}

// The words a release may put between an episode's show name and its marker, and between a film's name and its year:
// each seen in a real release name.
const SHOW_TAGS = new Set(['us', 'uk', 'au', 'tv', 'complete']);
const FILM_TAGS = new Set(['imax', '3d', '2d', 'hsbs', '3dbd', 'uhd', 'multi', 'german', 'en', 'nl', 'eng', 'ukr', 'subs', 'anime',
  'se', 'ue', 'special', 'extended', 'collector', 'collectors', 's', 'edition', 'theatrical', 'cut', 'remastered']);

/** The gap a dropped `&` leaves between two words, its two separators: `Tom..Jerry` for Tom & Jerry. */
const DROPPED_AND = /^([. _])\1$/;

/** Each place the name's words stand in the release words, one after another: its first word (`start`) and the word just
 *  after it (`end`). `gap`: the release's `gaps`; an `and` inside the name may be a dropped `&` (`DROPPED_AND`). */
function places(rel: string[], name: string[], gap: string[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  if (name.length === 0) return out;
  for (let start = 0; start < rel.length; start++) {
    let end = start;
    const stands = name.every((w, k) => {
      if (rel[end] === w) { end++; return true; }
      return w === 'and' && k > 0 && k < name.length - 1 && DROPPED_AND.test(gap[end] ?? '');
    });
    if (stands) out.push({ start, end });
  }
  return out;
}

const AKAS = [[], ['aka'], ['a', 'k', 'a']]; // what may join two of a title's names

/**
 * Whether a name that starts at release word i starts a name of its own, not the end of a longer one (`Call.Me.by
 * .Your.Name.2017` is not Your Name, `Taxi.Whats.Your.Name.2016` neither). It does when it is the first word, comes
 * after a bracket or quote (`[pcela] Your Name.`, `}Akira`), after a dash with a space beside it (`req 96401 -
 * Pushing.Daisies`), after a one-word group tag joined by a dash (`MegaMTBB-Kimi no Na wa`, `4kdvs-the.hitcher`), or
 * after another of the title's names, with or without `aka` (`Kimi.no.na.wa.aka.Your.Name`, `A.K.A`,
 * `Thief.Der.Einzelgaenger`), that name starting its own.
 */
function startsOwn(rel: string[], gap: string[], i: number, names: string[][]): boolean {
  if (i === 0 || /[[\](){}"]|\s-|-\s/.test(gap[i]) || (i === 1 && gap[i].includes('-'))) return true;
  return AKAS.some(aka => (aka.length === 0 || holdsAt(rel, aka, i - aka.length))
    && names.some(n => holdsAt(rel, n, i - aka.length - n.length) && startsOwn(rel, gap, i - aka.length - n.length, names)));
}

/** Whether the words `needle` stand in `hay` from word i. */
const holdsAt = (hay: string[], needle: string[], i: number) =>
  needle.length > 0 && i >= 0 && needle.every((w, k) => hay[i + k] === w);

const yearOf = (word: string | undefined): number | undefined => (full(YEAR, word) ? Number(word) : undefined);

/** The year that dates a film whose name ends before word j, past any FILM_TAGS and resolutions. */
function filmYear(rel: string[], j: number): number | undefined {
  for (const w of rel.slice(j)) {
    const y = yearOf(w);
    if (y) return y;
    if (!(FILM_TAGS.has(w) || full(VIDEO_TAG, w))) return undefined;
  }
  return undefined;
}

/** Whether an episode, season or date marker starts at word j, past any SHOW_TAGS, years and TVDB numbers. */
function episodeStart(rel: string[], j: number): boolean {
  for (let k = j; k < rel.length; k++) {
    const w = rel[k];
    if (full(MARKER, w) || full(NO_E, w) || (yearOf(w) && k + 2 < rel.length && isDigits(rel[k + 1]) && isDigits(rel[k + 2]))) {
      return true;
    }
    if (!(yearOf(w) || SHOW_TAGS.has(w) || full(TVDB_NUMBER, w))) return false;
  }
  return false;
}

const two = (n: number) => String(n).padStart(2, '0');

/**
 * The strict rule: whether the release is the title, with why not. The name starts a name of its own, not the end of a
 * longer one (`startsOwn`), and its `&` may be dropped (`Tom..Jerry`, `places`). A film's name is followed by a year within one of
 * its year, past only edition, language and video tags; an episode's show name by its marker (its episode, its season
 * when the release is a season pack, or its air date), past only show tags, years and TVDB numbers. The title's other
 * names are tried when its name does not fit. Answers `ok` and `why`;
 * `fits` says what fits when it passes; `against`, that the name says another year, season or episode (no extra proof
 * makes it sure).
 */
export function strictMatch(release: string, title: FlowTitle): { ok: boolean; why: string; fits?: string; against?: true } {
  return strictCheck(release, title, false);
}

/** The strict rule, optionally allowing mixed-script names' Latin leftovers (`allowLeftovers`, used only by `nameKeeps`
 *  so a leftover-only release stays in the list as maybe instead of being dropped). */
function strictCheck(release: string, title: FlowTitle, allowLeftovers: boolean): { ok: boolean; why: string; fits?: string; against?: true } {
  const rel = words(release);
  const { name } = title;
  const tried = [name, ...(title.otherNames ?? []).filter(Boolean)];
  const usable = allowLeftovers ? tried : tried.filter(n => !isLeftoverOnly(n, release));
  // Einzelgaenger, KuruluAY: each of a name's spellings (./nameFold.ts)
  const names = usable.flatMap(spellings).map(split);
  const gap = gaps(release);
  const found = names.flatMap(n => places(rel, n, gap));
  if (found.length === 0) return { ok: false, why: `the name "${name}" is not in it` };
  const spots = found.filter(({ start }) => startsOwn(rel, gap, start, names)).map(({ end }) => end);
  if (spots.length === 0) return { ok: false, why: `the name "${name}" is part of a longer name` };
  if (title.type === 'movie') {
    const year = /^\d{4}/.test(title.year ?? '') ? Number(title.year!.slice(0, 4)) : undefined;
    const years = spots.map(j => filmYear(rel, j)).filter((y): y is number => y !== undefined);
    if (years.length === 0) return { ok: false, why: `the name "${name}" is not followed by a year${year ? ` (${year} wanted)` : ''}` };
    if (year && !years.some(y => Math.abs(y - year) <= 1)) return { ok: false, why: `its year is ${years[0]}, not ${year}`, against: true };
    return { ok: true, why: '', fits: 'the name and year fit' };
  }
  const { season, episode, aired } = title;
  if (season === undefined || episode === undefined) return { ok: false, why: `the label "${name}" names no episode` };
  if (!spots.some(j => episodeStart(rel, j))) return { ok: false, why: `the name "${name}" is not followed by a season or episode` };
  if (aired && /^\d{4}-\d\d-\d\d$/.test(aired) && holds(rel, [aired.slice(0, 4), aired.slice(5, 7), aired.slice(8, 10)])) return { ok: true, why: '', fits: 'the name and air date fit' };
  const { episodes, seasons } = markers(rel);
  if (hasEpisode(episodes, season, episode)) return { ok: true, why: '', fits: 'the name and episode fit' };
  if (episodes.length > 0) {
    let [s, e] = episodes[0];
    for (const [es, elo] of episodes) if (es < s || (es === s && elo < e)) { s = es; e = elo; }
    return { ok: false, why: `it is S${two(s)}E${two(e)}, not S${two(season)}E${two(episode)}`, against: true };
  }
  if (seasons.some(([lo, hi]) => season >= lo && season <= hi)) return { ok: true, why: '', fits: 'the name and season fit (a season pack)' };
  if (seasons.length > 0) {
    const first = seasons.reduce((m, [lo]) => (lo < m ? lo : m), seasons[0][0]);
    return { ok: false, why: `it is a pack of season ${first}, not season ${season}`, against: true };
  }
  return { ok: false, why: `it names no season or episode (S${two(season)}E${two(episode)} wanted)` };
}

// --------------------------------------------------------------------------- the yearless film rule

/** A film's main name: its name before a subtitle (`Battle Through the Heavens: The Battle of Two Emperors` →
 *  `Battle Through the Heavens`), what a release names first, the subtitle often in other words. */
export function mainName(name: string): string {
  return name.split(/:\s| - /)[0].trim();
}

// The patterns (EPISODE, YEAR, TAG_WORDS, FILLER): an episode, season or part marker,
// a year, the words where a release name's own words end and its tags begin, and the words a film's release may add.
const EPISODE_MARK = /(?<![A-Za-z0-9])(?:S\d{1,2}[ ._-]*E\d{1,4}|S\d{1,2}|E\d{2,4}|ep\.?[ ._-]*\d+|episode|season|\d{1,2}x\d{2,3})(?![A-Za-z0-9])|\s-\s\d{1,4}(?=\s|$|\[|\()/gi;
const ANY_YEAR = /(?<![A-Za-z0-9])((?:19|20)\d\d)(?![A-Za-z0-9])/g;
const TAG_WORDS = new Set(['480p', '576p', '720p', '1080p', '1080i', '2160p', '4k', 'uhd', 'hd', 'sd', 'bluray', 'bdrip', 'brrip',
  'bdremux', 'remux', 'web', 'webrip', 'webdl', 'hdtv', 'dvdrip', 'dvd', 'hdrip', 'x264', 'x265', 'h264', 'h265', 'hevc', 'avc',
  'hdr', 'hdr10', 'dv', 'proper', 'repack', 'internal', 'multi', 'dual', 'uncut', 'extended', 'remastered', 'imax', '10bit',
  'aac', 'ddp', 'dts', 'ac3', 'subbed', 'dubbed', 'complete']);
const FILLER = new Set(['movie', 'film', 'the', 'of', 'a', 'an', 'and']);

/**
 * The yearless film rule: whether a release is the film when it is named as anime
 * groups name a film, `[Group] <main name> Movie - <subtitle> [tags]`, with no year. After any leading `[group]` tags
 * the name begins with the film's main name, every word after it up to its first tag (a resolution, a source, a codec,
 * a year, a bracket) is a word of the title's names or `movie`, `film`, `the`, `of`, `a`, `an`, `and`; it holds no
 * episode, season or part marker (S05E217, S01, E12, `- 219`), and no year but the film's (a marker or a number that is
 * a word of the title's names is the title's own).
 *
 * It keeps only the last search's results (`yearlessFilmKeeps`), and a Source only it keeps is a maybe, never sure
 * (`markSources`): the strict rule and its quick-check copy are unchanged.
 */
export function yearlessFilmMatch(release: string, title: FlowTitle): { ok: boolean; why: string } {
  if (title.type !== 'movie') return { ok: false, why: 'not a film' };
  const names = [title.name, ...(title.otherNames ?? [])].filter(Boolean);
  const own = new Set(names.flatMap(words));
  const marker = [...release.matchAll(EPISODE_MARK)].find(m => !words(m[0]).every(w => own.has(w)));
  if (marker) return { ok: false, why: `an episode or season marker (${marker[0].trim()})` };
  const year = /^\d{4}/.test(title.year ?? '') ? title.year!.slice(0, 4) : undefined;
  const other = [...release.matchAll(ANY_YEAR)].map(m => m[1]).find(y => y !== year && !own.has(y));
  if (other) return { ok: false, why: `another year (${other})` };
  const head = release.replace(/^\s*"?(?:\s*[[(【][^\])】]*[\])】])+/, '').split(/[[(【]/)[0];
  const got = words(head);
  const main = words(mainName(title.name));
  if (main.length === 0 || !main.every((w, i) => got[i] === w)) return { ok: false, why: `a name not beginning with ${mainName(title.name)}` };
  for (const w of got.slice(main.length)) {
    if (TAG_WORDS.has(w) || full(YEAR, w) || /^\d{3,4}p$/.test(w)) break;
    if (!FILLER.has(w) && !own.has(w)) return { ok: false, why: `a word not in the title's names (${w})` };
  }
  return { ok: true, why: '' };
}

// --------------------------------------------------------------------------- the flow

/** The loose rule: the inherited text-search match, over the title's name and its other names. */
export function looseMatch(release: string, title: FlowTitle): boolean {
  return isTextSearchMatch(title.name, release, title.year, title.country, title.otherNames, title.titleYear);
}

/** The loose rule with leftover-only mixed-script names omitted, so an ID-found leftover alone never earns `id` or
 *  `size` proof in `markSources` and stays an odd name (`nameCheck: 'unsure'`). */
function looseWithoutLeftovers(release: string, title: FlowTitle): boolean {
  const main = isLeftoverOnly(title.name, release) ? '' : title.name;
  const others = (title.otherNames ?? []).filter(n => !isLeftoverOnly(n, release));
  if (!main && others.length === 0) return false;
  return isTextSearchMatch(main || others[0], release, title.year, title.country, main ? others : others.slice(1), title.titleYear);
}

/**
 * Search Flow's answer for one release of a title: **sure** when the strict rule passes it (kept even where the loose
 * rule would drop it: a sure Source is never dropped), **maybe** when only the loose rule keeps it, **dropped** when
 * neither fits. The why of a maybe or a drop is the strict rule's.
 */
export function searchFlow(release: string, title: FlowTitle): FlowVerdict {
  const strict = strictMatch(release, title);
  if (strict.ok) return { flow: 'sure', why: strict.fits! };
  return { flow: looseMatch(release, title) ? 'maybe' : 'dropped', why: strict.why };
}

/** A title's search as its name filters see it: the title, the indexer being asked (when one is), and with the dev
 *  switch on the releases each indexer's name filter dropped, with why (`dropped`, keyed by indexer). */
interface Searching { title: FlowTitle; indexer?: string; dropped?: Map<string, Map<string, string>> }

const searching = new AsyncLocalStorage<Searching>();

/** Run a title's search (Kaiju Search) with its title known to every name filter inside it (`nameKeeps`); with
 *  `record`, the releases they drop are kept for `droppedBy` (the dev switch's search lines). */
export function withFlowTitle<T>(title: FlowTitle, fn: () => T, record = false): T {
  return searching.run({ title, ...(record ? { dropped: new Map() } : {}) }, fn);
}

/** Run one indexer's queries inside a title's search, so what its name filter drops is put down to it. */
export function withSearchIndexer<T>(indexer: string, fn: () => T): T {
  const s = searching.getStore();
  return s ? searching.run({ ...s, indexer }, fn) : fn();
}

/** The releases each indexer's name filter dropped in this search, with why; empty unless the search records
 *  them. */
export function droppedBy(): Map<string, Map<string, string>> {
  return searching.getStore()?.dropped ?? new Map();
}

/**
 * The searchers' name filter: Search Flow's keep. The loose rule with the searcher's own name for the query (its
 * arguments are `isTextSearchMatch`'s), or the strict rule on the title being searched (`withFlowTitle`), so a
 * release the strict rule passes is kept even where the loose rule would drop it, and so is one that fits another
 * TMDB/TVDB name of the title (`knownNames`, extra proof), or whose name is followed by the episode's number
 * (a counted number too): the loose rule drops every fansub name (`[SubsPlease] One Piece - 1071`), so a number
 * fit only proving would never see one listed. Outside a search, the loose rule.
 */
export function nameKeeps(name: string, release: string, year?: string, country?: string, otherNames?: string[], titleYear?: string): boolean {
  if (isTextSearchMatch(name, release, year, country, otherNames, titleYear)) return true;
  const s = searching.getStore();
  if (s === undefined) return false;
  const against = saysAnother(release, s.title);
  // Allow mixed-script leftovers here so a leftover-only release is never dropped (markSources keeps it maybe).
  if (strictCheck(release, s.title, true).ok || fitsKnownName(release, s.title, true)
    || fitsNumber(release, s.title, against, s.title.numbers, true)) return true;
  if (s.dropped) {
    const key = s.indexer ?? '';
    if (!s.dropped.has(key)) s.dropped.set(key, new Map());
    s.dropped.get(key)!.set(release, strictMatch(release, s.title).why);
  }
  return false;
}

/** The name filter of a film's last search: what `nameKeeps` keeps, and a release the yearless film rule fits
 *  (`yearlessFilmMatch`) on the title being searched. Outside a search, `nameKeeps`. */
export function yearlessFilmKeeps(name: string, release: string, year?: string, country?: string, otherNames?: string[], titleYear?: string): boolean {
  const s = searching.getStore();
  if (s && yearlessFilmMatch(release, s.title).ok) return true;
  return nameKeeps(name, release, year, country, otherNames, titleYear);
}

/** What the list path knows of a title (its SearchContext), as Search Flow judges releases against it. */
export function flowTitleOf(ctx: {
  type: string; title: string; year?: string; season?: number; episode?: number; country?: string; titleYear?: string;
  otherNames?: OtherNames; episodeAired?: string;
  animeNumbers?: { absolute?: number; counted?: true; own?: { name: string; episode: number } };
  absoluteEpisodeNumber?: number; tvdbPriorSeasonsCount?: number; priorSeasonsEpisodeCount?: number;
  remembered?: { way: RememberedWay };
}): FlowTitle {
  const asked = [...namesAsked(ctx.otherNames, 'asked'), ...namesAsked(ctx.otherNames, 'short')];
  const otherNames = [...new Set(asked.filter(n => n && n !== ctx.title))];
  const knownNames = namesAsked(ctx.otherNames, 'proof');
  const origins = originsOf(ctx.otherNames, ctx.title, ctx.remembered?.way);
  return {
    type: ctx.type === 'series' ? 'series' : 'movie',
    name: ctx.title, otherNames, year: ctx.year, season: ctx.season, episode: ctx.episode, aired: ctx.episodeAired,
    country: ctx.country, titleYear: ctx.titleYear,
    ...(knownNames.length ? { knownNames: knownNames.filter(n => n && n !== ctx.title && !otherNames.includes(n)) } : {}),
    ...(numbersOf(ctx, otherNames, knownNames)),
    ...(Object.keys(origins).length > 0 ? { origins } : {}),
    ...(rememberedOf(ctx)),
  };
}

/** The way Search memory holds for the show, as the search asks it: a way by number with the number its query
 *  asks, this episode's own cour's for an own way (`ownCourWay` names any own query Search memory's), else the number
 *  counted straight through (`absoluteOf`, the one memoryAsk and the ask from the start take). */
function rememberedOf(ctx: Parameters<typeof flowTitleOf>[0]): Pick<FlowTitle, 'remembered'> {
  const way = ctx.remembered?.way;
  if (!way) return {};
  if (way.numbering === 'own') {
    const own = ctx.animeNumbers?.own;
    return { remembered: { name: own?.name ?? way.name, numbering: 'own', ...(own ? { episode: own.episode } : {}) } };
  }
  if (way.numbering === 'absolute') {
    const absolute = absoluteOf(ctx);
    return { remembered: { name: way.name, numbering: 'absolute', ...(absolute ? { episode: absolute.number, ...(absolute.counted ? { counted: true as const } : {}) } : {}) } };
  }
  return { remembered: { name: way.name, numbering: way.numbering } };
}

/** An anime episode's numbers with the names each goes with: counted straight through with every name of the
 *  title (`counted` when not TVDB's own), its own cour's episode with the cour's name. */
function numbersOf(ctx: Parameters<typeof flowTitleOf>[0], otherNames: string[], knownNames: string[]): Pick<FlowTitle, 'numbers'> {
  const { absolute, counted, own } = ctx.animeNumbers ?? {};
  const numbers: FlowNumber[] = [
    ...(absolute !== undefined ? [{ names: [ctx.title, ...otherNames, ...knownNames].filter(Boolean), episode: absolute, numbering: 'absolute' as const, ...(counted ? { counted } : {}) }] : []),
    ...(own ? [{ names: [own.name], episode: own.episode, numbering: 'own' as const }] : []),
  ];
  return numbers.length > 0 ? { numbers } : {};
}

/** The kinds of extra proof that make a maybe sure: the ID search returned it too, the video file inside its NZB
 *  fits, its size fits, it fits another TMDB/TVDB name of the title, or an anime's number follows its
 *  name. */
export type FlowProof = 'id' | 'nzb video' | 'size' | 'other name' | 'episode number' | 'search memory' | 'name lookup';

/** A Source of a title's list as Search Flow marks it: its release name, and what Kaiju Search knows of it: the ways
 *  that found it and its size (bytes). */
export interface FlowSource { title: string; foundBy?: readonly string[]; size?: number }

/** Whether an ID search found the Source (a way `id:<kind>`, Kaiju Search's FoundBy; `id` before it). */
const foundById = (source: FlowSource): boolean => !!source.foundBy?.some(w => w.startsWith('id'));
/** Whether the way Search memory holds for the show found the Source (a way `memory:`). */
const foundByMemory = (source: { foundBy?: readonly string[] }): boolean => !!source.foundBy?.some(isMemoryWay);

/** An odd name: a Source an ID search found whose name fits none of the title's names, not even by the loose rule
 *  (`loose` false), so nothing but the ID search keeps it in the list. */
const isOddName = (source: FlowSource, loose: boolean): boolean => !loose && foundById(source);

/** Two sizes are one upload's within 0.1 % (indexers round a size), of a Source big enough to be a film or episode. */
const MIN_PROOF_SIZE = 100 * 1024 ** 2;
const sameSize = (a: number, b: number) => a >= MIN_PROOF_SIZE && b >= MIN_PROOF_SIZE && Math.abs(a - b) <= Math.max(a, b) * 0.001;

/** A marked Source: sure or maybe with why, and the extra proof that made it sure, when one did. An odd name the name
 *  lookup did not make sure carries what it said (`nameCheck`): another title's name (the list drops it), or unsure. */
export type Marked<T> = T & { flow: FlowMark['flow']; flowWhy: string; proof?: FlowProof; nameCheck?: 'another' | 'unsure' };

/** The name lookup's answer for a release, when it has one (`NameLookup`, read by the list's rule). */
export type NameAnswers = (release: string) => NameAnswer | undefined;

/** The other TMDB/TVDB name of the title (`knownNames`) the release fits by the strict rule, if one. */
function fitsKnownName(release: string, title: FlowTitle, allowLeftovers = false): string | undefined {
  return (title.knownNames ?? []).find(n => strictCheck(release, { ...title, name: n, otherNames: [] }, allowLeftovers).ok);
}

/** A word that numbers an episode: `1071`, `e1071`, `ep1071`, each maybe with a version (`1071v2`). */
const NUMBERED = /^(?:e|ep)?(\d{1,4})(?:v\d)?$/;
/** Words a fansub name may put between a name and its number: `ep`, `episode`, `e` (`One Piece - Episode 1071`). */
const NUMBER_WORDS = new Set(['e', 'ep', 'episode']);

/**
 * The anime number a release's name is followed by, with the name: `[SubsPlease] One Piece - 1071 (1080p)`,
 * `One.Piece.E1071.1080p` fit One Piece's 1071. The number must be the next word after the name (past `ep` or
 * `episode`), not followed by another number (`Show 2 - 05` is not episode 2); none when the release's name says
 * another season or episode (`against`, the strict rule's), as no proof makes that sure. `numbers`: the title's, or
 * only those that are proof.
 */
function fitsNumber(release: string, title: FlowTitle, against: boolean, numbers = title.numbers, allowLeftovers = false): { name: string; episode: number; numbering: 'absolute' | 'own' } | undefined {
  if (against || !numbers?.length) return undefined;
  const rel = words(release), gap = gaps(release);
  for (const { names, episode, numbering } of numbers) {
    for (const name of names) {
      if (!allowLeftovers && isLeftoverOnly(name, release)) continue;
      for (let { end: j } of places(rel, words(name), gap)) {
        while (NUMBER_WORDS.has(rel[j])) j++;
        const m = full(NUMBERED, rel[j]);
        if (m && Number(m[1]) === episode && !isDigits(rel[j + 1])) return { name, episode, numbering: numbering ?? 'absolute' };
      }
    }
  }
  return undefined;
}

/**
 * Whether a name is a subtitle name of the title: an other name whose words begin with all the words
 * of the main name, or of another of its names, and go on past them ("Ah! My Goddess: Flights of Fancy"
 * after "Ah! My Goddess"; "Aa! Megami-sama! Sorezore no Tsubasa" after "Aa! Megami-sama!"), the words compared as the
 * strict rule compares names. TVDB gives a sequel it holds as a later season its names as the show's own, so a number
 * after one says nothing about which season it is. The main name is never one.
 */
function isSubtitleName(name: string, title: FlowTitle): boolean {
  const w = words(name);
  const main = words(title.name);
  if (w.length === main.length && w.every((x, k) => main[k] === x)) return false;
  return [title.name, ...(title.otherNames ?? []), ...(title.knownNames ?? [])].some(other => {
    const o = words(other);
    return o.length > 0 && o.length < w.length && o.every((x, k) => w[k] === x);
  });
}

/**
 * The title's numbers that prove a release is the episode: not one counted from the seasons before it, each
 * with the names it proves with, its subtitle names left out (a number after one proves nothing). With
 * `subtitles`, each with only the subtitle names left out, for the why of a maybe. A cour's own number keeps its cour's
 * name either way, though that name is the show's name with more words ("Spy x Family Part 2"): it is that cour's, not
 * one of the title's names.
 */
function proofNumbers(title: FlowTitle, subtitles = false): FlowNumber[] {
  return (title.numbers ?? []).filter(n => !n.counted)
    .map(n => (n.numbering === 'own' ? n : { ...n, names: n.names.filter(name => isSubtitleName(name, title) === subtitles) }));
}

/**
 * Whether a release's name says another season or episode than the title's, so that no proof makes it sure: the
 * strict rule's `against`, the name Search memory holds for the show one of the title's names for it (a show
 * that is not anime asks by a remembered name it does not otherwise ask by); or, for an episode, an episode marker
 * anywhere in it none of which is the episode, after a fansub's number too (`Show - 14 [S02E02]`: the strict
 * rule reads the markers only when one follows a name).
 */
function saysAnother(release: string, title: FlowTitle): boolean {
  const named = title.remembered ? { ...title, otherNames: [...(title.otherNames ?? []), title.remembered.name] } : title;
  if (strictMatch(release, named).against) return true;
  if (title.type !== 'series' || title.season === undefined || title.episode === undefined) return false;
  const { episodes } = markers(words(release));
  return episodes.length > 0 && !hasEpisode(episodes, title.season, title.episode);
}

/**
 * Search memory's proof: the way it holds for the show found the Source, and the Source's name says no other
 * season or episode (`against`). A way by number proves only a name followed by the number it asked, and never a
 * number counted from the seasons before: the strict rule reads no `E05` or `- 05`.
 */
function memoryProves(source: FlowSource, title: FlowTitle, against: boolean): boolean {
  const m = title.remembered;
  if (!m || against || !foundByMemory(source)) return false;
  if (m.numbering !== 'absolute' && m.numbering !== 'own') return true;
  return m.episode !== undefined && !m.counted && fitsNumber(source.title, title, false, memoryNumbers(title, false)) !== undefined;
}

/** The number Search memory's way by number asked, with the names it proves with: the remembered name and the
 *  title's, its subtitle names left out, or with `subtitles` only those. None for another way, or a number
 *  counted from the seasons before. */
function memoryNumbers(title: FlowTitle, subtitles: boolean): FlowNumber[] {
  const m = title.remembered;
  if (!m || (m.numbering !== 'absolute' && m.numbering !== 'own') || m.episode === undefined || m.counted) return [];
  const names = [m.name, title.name, ...(title.otherNames ?? [])].filter(name => isSubtitleName(name, title) === subtitles);
  return [{ names, episode: m.episode }];
}

/**
 * The subtitle name a maybe's number follows, when a number after it would have been proof but for it: one the
 * title's numbers go with, or Search memory's way by number (`memoryNumbers`) when that way found it.
 */
function subtitleBefore(source: FlowSource, title: FlowTitle, against: boolean): string | undefined {
  const numbers = [...proofNumbers(title, true), ...(foundByMemory(source) ? memoryNumbers(title, true) : [])];
  return fitsNumber(source.title, title, against, numbers)?.name;
}

/**
 * The extra proof a maybe has in its list, with why; none when it has none. The ID search backs only a name the loose
 * rule keeps (an indexer files a release under a wrong ID); another TMDB/TVDB
 * name and the size of a sure Source (`sure`, the list's) are proof on their own, but a size never proves an odd name
 * (`isOddName`: another title's upload can have its size by chance). A name that says another year, season
 * or episode (`against`) has none but another name.
 */
function listProof(source: FlowSource, title: FlowTitle, loose: boolean, against: boolean, sure: FlowSource[]): { proof: FlowProof; why: string } | undefined {
  if (memoryProves(source, title, against)) return { proof: 'search memory', why: 'the way that found the show\'s last played Source found it (Search memory)' };
  if (!against && loose && foundById(source)) return { proof: 'id', why: 'the ID search returned it too' };
  const twin = against || !source.size || isOddName(source, loose) ? undefined : sure.find(s => s.size && sameSize(s.size, source.size!));
  if (twin) return { proof: 'size', why: `it is the size of a sure Source, ${twin.title}` };
  const other = fitsKnownName(source.title, title);
  if (other) return { proof: 'other name', why: `it fits another name of the title, "${other}"` };
  const numbered = fitsNumber(source.title, title, against, proofNumbers(title));
  if (numbered) return { proof: 'episode number', why: `its number fits, "${numbered.name}" episode ${numbered.episode}` };
  return undefined;
}

/** The strict and loose rules' verdict on a release name for a title, kept by the name as long as the title's facts are. */
const keptVerdicts = new WeakMap<FlowTitle, ReturnType<typeof readVerdicts>>();
const readVerdicts = (title: FlowTitle) => keptByName(name => ({
  v: searchFlow(name, title),
  loose: looseWithoutLeftovers(name, title),
  against: saysAnother(name, title),
}));
function verdictsOf(title: FlowTitle): ReturnType<typeof readVerdicts> {
  let kept = keptVerdicts.get(title);
  if (!kept) keptVerdicts.set(title, kept = readVerdicts(title));
  return kept;
}

/**
 * Mark every Source of a title's list sure or maybe, with why (`flow`, `flowWhy`). Every Source in it has stayed: the
 * searchers dropped what Search Flow drops (`nameKeeps`), and a result found by ID, which no name rule drops, is marked
 * too; one neither rule fits by its name is a maybe that says so. A maybe with extra proof is sure, with the
 * proof (`proof`) and why, and its name's why after it, except one only a film's last search keeps (the yearless film
 * rule): it stays a maybe. A maybe whose number follows only a subtitle name says so. An odd name (`isOddName`) with no
 * other proof takes the name lookup's answer (`names`): sure when a service gives its name for the title, marked
 * another title's (`nameCheck`, the list drops it) or unsure (it plays last, with a mark); none of this when the
 * title's own name is not known. New objects; the list's order is kept.
 */
export function markSources<T extends FlowSource>(sources: T[], title: FlowTitle, names?: NameAnswers): Marked<T>[] {
  const byName = verdictsOf(title);
  const verdicts = sources.map(source => ({ source, ...byName(source.title) }));
  const sure = verdicts.filter(x => x.v.flow === 'sure').map(x => x.source);
  return verdicts.map(({ source, v, loose, against }) => {
    if (v.flow === 'sure') return { ...source, flow: v.flow, flowWhy: v.why };
    const why = loose ? v.why : `${v.why}; the loose rule does not fit it either`;
    if (!loose && !foundById(source) && yearlessFilmMatch(source.title, title).ok) {
      // Only the last search's yearless film rule kept it: a maybe, never sure, so no extra proof is sought
      return { ...source, flow: 'maybe' as const, flowWhy: `a yearless film name only the last search keeps; ${why}` };
    }
    const proved = listProof(source, title, loose, against, sure);
    if (proved) return { ...source, flow: 'sure' as const, flowWhy: `${proved.why}; by its name alone: ${why}`, proof: proved.proof };
    const odd = !!title.name && isOddName(source, loose); // no check when the title's own name is not known (Babe)
    if (odd) {
      // An odd name: the name lookup's answer, when it has one
      const answer = names?.(source.title);
      if (answer?.verdict === 'asked') {
        return { ...source, flow: 'sure' as const, flowWhy: `${answer.service} gives its name, "${answer.name}", for the title; by its name alone: ${why}`, proof: 'name lookup' as const };
      }
      if (answer?.verdict === 'another') {
        return { ...source, flow: 'maybe' as const, flowWhy: `its name is another title's, "${answer.other}" (${answer.service}); by its name alone: ${why}`, nameCheck: 'another' as const };
      }
    }
    const subtitle = subtitleBefore(source, title, against);
    const flowWhy = subtitle ? `${why}; its number follows "${subtitle}", a subtitle name, which proves nothing` : why;
    return { ...source, flow: 'maybe' as const, flowWhy, ...(odd ? { nameCheck: 'unsure' as const } : {}) };
  });
}

/**
 * The Play-time check's extra proof: a maybe whose NZB holds a video file (`videoName`, read when the check
 * fetches it) that fits the title by the strict rule is sure, with why; an odd name too, its odd mark gone. Undefined when it proves nothing: a sure Source,
 * no video file named (an archive), or a file that does not fit. A new object.
 */
export function videoProof<T extends { title: string; flow?: FlowMark['flow']; flowWhy?: string }>(
  source: T, videoName: string | undefined, title: FlowTitle,
): Marked<T> | undefined {
  if (source.flow !== 'maybe' || !videoName || !strictMatch(videoName, title).ok) return undefined;
  const why = `the video file inside its NZB fits, ${videoName}`;
  // An odd name proved so is sure from then on: its odd mark goes
  const { nameCheck: _odd, ...rest } = source as T & { nameCheck?: unknown };
  return { ...(rest as T), flow: 'sure', proof: 'nzb video', flowWhy: `${why}; by its name alone: ${source.flowWhy ?? ''}` };
}

/** A year in a release name: 1920 to 2039, not a resolution (`2160p`) nor part of a longer number. */
const RELEASE_YEAR = /(?<!\d)(?:19[2-9]\d|20[0-3]\d)(?![\dp])/g;
/** An episode marker in a release name: S01E02; else a season's (S01, "Season 1") or a dated episode's (2008.03.02). */
const RELEASE_EPISODE = /(?<![a-z0-9])s\d{1,3}e\d{1,4}/i;
const RELEASE_SEASON = /(?<![a-z0-9])(?:s\d{1,3}(?![0-9e])|season[\s._-]*\d{1,3}(?!\d))/i;
const RELEASE_DATE = /(?<!\d)(?:19|20)\d\d[.\-_ ]\d\d[.\-_ ]\d\d(?!\d)/;
/** What makes the words before a year or marker no name to look up: a bracket, a site, a hash, a counter, an ID. */
const NOT_A_NAME = /[[\]<>{}"|@?=#/+()]|www|\d{5,}|tt\d|^\W/i;

/**
 * The name an odd name's release gives, as the name lookup asks it: the words before a film's year (the one
 * at most a year off the title's, when one is), or before a show's episode marker, else its season's (a pack: S01,
 * "Season 1") or its date (a daily show), dots and underscores read as spaces. None
 * when it has no year or marker after a name, or what stands before it is no plain name (`[1/2]`, a site, a hash):
 * such a Source stays unsure.
 */
export function oddNameQuery(release: string, title: FlowTitle): { name: string; kind: 'movie' | 'series'; year?: number } | undefined {
  const text = release.trim();
  let at: number | undefined, year: number | undefined;
  if (title.type === 'movie') {
    const years = [...text.matchAll(RELEASE_YEAR)].filter(m => m.index! > 0);
    const wanted = Number(title.year);
    const m = years.find(y => wanted && Math.abs(Number(y[0]) - wanted) <= 1) ?? years[0];
    if (m) { at = m.index; year = Number(m[0]); }
  } else {
    at = (RELEASE_EPISODE.exec(text) ?? RELEASE_SEASON.exec(text) ?? RELEASE_DATE.exec(text))?.index;
  }
  if (!at) return undefined;
  const name = text.slice(0, at).replace(/[._]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s\-([]+|[\s\-([]+$/g, '');
  if (!name || name.length > 90 || NOT_A_NAME.test(name)) return undefined;
  return { name, kind: title.type, ...(year !== undefined ? { year } : {}) };
}

/** Whether an odd name's release says another year, season or episode than the title's (`saysAnother`; a film's year is the
 *  one after the name looked up, whichever name that is, and may be one off): that a service gives its name for the title
 *  is then no proof. */
export function oddNameSaysAnother(release: string, title: FlowTitle): boolean {
  const said = oddNameQuery(release, title)?.year, year = Number(title.year?.slice(0, 4));
  return (said !== undefined && !!year && Math.abs(said - year) > 1) || saysAnother(release, title);
}

/** The Play entry's Walk order: the sure Sources first, those Search memory's way found before the rest, then the
 *  maybe ones, and last the odd names the name lookup left unsure, each in list order. A Source with no mark (a
 *  list from before Search Flow) counts as sure, so an old list keeps its order. */
export function sureFirst<T extends { flow?: FlowMark['flow']; foundBy?: readonly string[]; nameCheck?: string }>(sources: T[]): T[] {
  const sure = sources.filter(s => s.flow !== 'maybe');
  const maybe = sources.filter(s => s.flow === 'maybe');
  return [...sure.filter(foundByMemory), ...sure.filter(s => !foundByMemory(s)),
    ...maybe.filter(s => s.nameCheck !== 'unsure'), ...maybe.filter(s => s.nameCheck === 'unsure')];
}

/**
 * The name a release of an episode is posted under, when it is not the title's main name in its season (Search
 * memory): another name of the title (asked by or not) in its season, or a name followed by the episode's number,
 * counted straight through or in its own cour. None for a film, or a release the main name in its season fits.
 */
export function namedBy(release: string, title: FlowTitle): { name: string; numbering: 'season' | 'absolute' | 'own' } | undefined {
  if (title.type !== 'series' || strictMatch(release, { ...title, otherNames: [] }).ok) return undefined;
  for (const name of [...(title.otherNames ?? []), ...(title.knownNames ?? [])]) {
    if (name !== title.name && strictMatch(release, { ...title, name, otherNames: [] }).ok) return { name, numbering: 'season' };
  }
  const numbered = fitsNumber(release, title, saysAnother(release, title));
  return numbered ? { name: numbered.name, numbering: numbered.numbering } : undefined;
}
