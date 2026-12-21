/**
 * AniList in the Title lookup: an anime's own entry for the requested season, whose names join the
 * anime's Other names. AniList keeps each season as an entry of its own, with its own year and names (Frieren: 2023,
 * "2nd Season" 2026), so the show is matched once, by its first season, and the season's entry is reached by AniList's
 * own SEQUEL links over TV entries (no ONAs, specials or mini-anime).
 *
 * The match: TMDB's original title against AniList's native title, the year ±1 and the format (TV, or a film) agreeing.
 * No match, or more than one, and AniList gives nothing: Codename: Kaiju never guesses. Matches are kept per show and season
 * on disk with the offline anime lists (config/anime-db), so AniList is asked once per show and season, across restarts.
 * No key; fixed values, no setting.
 */

import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { userAgent } from '../userAgent.js';
import { timeTitleRequest } from '../utils/stepTiming.js';
import { aboutTitle, named } from '../utils/appLog.js';
import { replaceFile } from '../utils/replaceFile.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORE_FILE = path.join(__dirname, '..', '..', 'config', 'anime-db', 'anilist-seasons.json');
const ANILIST_URL = 'https://graphql.anilist.co';
/** How long a kept answer lasts: a match 30 days, no match a day (a new season's entry may come). */
const KEEP_MATCH_MS = 30 * 86_400_000;
const KEEP_NONE_MS = 86_400_000;

/** An AniList entry's names. */
export interface AnilistEntry { id: number; romaji?: string; english?: string; synonyms: string[] }

interface Media {
  id: number; format?: string | null; seasonYear?: number | null; startDate?: { year?: number | null } | null;
  title?: { romaji?: string | null; english?: string | null; native?: string | null } | null; synonyms?: string[] | null;
  relations?: { edges?: { relationType?: string; node?: { id: number; format?: string | null } }[] } | null;
}

const FIELDS = 'id idMal type format status episodes season seasonYear startDate { year month day } title { romaji english native } synonyms countryOfOrigin isAdult relations { edges { relationType node { id type format seasonYear startDate { year month day } title { romaji english native } } } }';
const SEARCH = `query ($search: String) { Page(perPage: 10) { media(search: $search, type: ANIME) { ${FIELDS} } } }`;
const BY_ID = `query ($id: Int) { Media(id: $id, type: ANIME) { ${FIELDS} } }`;

/** What is kept, by `show` (the first season's entry id) and by `show#hops` (the season's entry): null for none. */
type Kept = Record<string, { value: number | AnilistEntry | null; at: number }>;
let kept: Kept | undefined;

function store(): Kept {
  if (!kept) {
    try { kept = JSON.parse(fs.readFileSync(STORE_FILE, 'utf-8')) as Kept; } catch { kept = {}; }
  }
  return kept;
}

function keptValue<T>(key: string): T | null | undefined {
  const k = store()[key];
  if (!k) return undefined;
  if (Date.now() - k.at > (k.value === null ? KEEP_NONE_MS : KEEP_MATCH_MS)) return undefined;
  return k.value as T | null;
}

function keep(key: string, value: number | AnilistEntry | null): void {
  store()[key] = { value, at: Date.now() };
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    replaceFile(STORE_FILE, JSON.stringify(kept), 0o600);
  } catch (err) {
    console.warn(`⚠️  AniList: could not keep its matches: ${(err as Error).message}`);
  }
}

async function ask(query: string, variables: Record<string, unknown>): Promise<any> {
  const response = await timeTitleRequest('AniList', 'season', () => axios.post(ANILIST_URL, { query, variables }, {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': userAgent() },
    timeout: 5000,
    validateStatus: s => s === 200 || s === 404,
  }));
  return response.data?.data;
}

/** A native title as compared: width and case folded, no spaces ("進撃の巨人 Season２" → "進撃の巨人season2"). */
const nativeKey = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

const yearOf = (m: Media): number | undefined => m.startDate?.year ?? m.seasonYear ?? undefined;

const entryOf = (m: Media): AnilistEntry => ({
  id: m.id,
  ...(m.title?.romaji ? { romaji: m.title.romaji } : {}),
  ...(m.title?.english ? { english: m.title.english } : {}),
  synonyms: m.synonyms ?? [],
});

/** The one SEQUEL of an entry that is a TV entry; undefined when it has none, or more than one. */
function tvSequel(m: Media): number | undefined {
  const sequels = (m.relations?.edges ?? []).filter(e => e.relationType === 'SEQUEL' && e.node?.format === 'TV');
  return sequels.length === 1 ? sequels[0].node!.id : undefined;
}

/**
 * The AniList entry of an anime's season: the show (`show`, e.g. its IMDb id) matched by TMDB's original title, year
 * (±1; with no year, no match) and format (`TV` for a show, `MOVIE` for a film), then `hops` TV sequels on
 * (0 the first season, or the film). Null when there is no match, more than one, or no single TV sequel where one is
 * needed. A failure to reach AniList throws, and
 * nothing is kept.
 */
export async function anilistSeason(show: string, original: string, year: string | undefined, format: 'TV' | 'MOVIE', hops: number): Promise<AnilistEntry | null> {
  const seasonKey = `${show}#${hops}`;
  const keptSeason = keptValue<AnilistEntry>(seasonKey);
  if (keptSeason !== undefined) return keptSeason;

  let first = keptValue<number>(show);
  let current: Media | undefined;
  if (first === undefined) {
    const data = await ask(SEARCH, { search: original });
    const found: Media[] = data?.Page?.media ?? [];
    const want = nativeKey(original), y = year ? parseInt(year, 10) : undefined;
    const matches = found.filter(m => m.title?.native && nativeKey(m.title.native) === want && m.format === format
      && y !== undefined && yearOf(m) !== undefined && Math.abs(yearOf(m)! - y) <= 1);
    if (matches.length !== 1) {
      console.log(`🎌 AniList: ${matches.length === 0 ? 'no match' : `${matches.length} matches`} for "${named(original)}"${aboutTitle(` (${format}${year ? `, ${year}` : ''})`)}; left out`);
      keep(show, null);
      keep(seasonKey, null);
      return null;
    }
    current = matches[0];
    first = current.id;
    keep(show, first);
  }
  if (first === null) {
    keep(seasonKey, null);
    return null;
  }
  for (let hop = 0; hop < hops; hop++) {
    if (!current) current = (await ask(BY_ID, { id: first }))?.Media ?? undefined;
    const next = current ? tvSequel(current) : undefined;
    if (next === undefined) {
      console.log(`🎌 AniList: no single TV sequel after entry ${named(current?.id ?? first)}; season left out`);
      keep(seasonKey, null);
      return null;
    }
    current = (await ask(BY_ID, { id: next }))?.Media ?? undefined;
    if (!current) {
      keep(seasonKey, null);
      return null;
    }
  }
  if (!current) current = (await ask(BY_ID, { id: first }))?.Media ?? undefined;
  const entry = current ? entryOf(current) : null;
  keep(seasonKey, entry);
  if (entry) console.log(`🎌 AniList: ${named(show)} season entry ${named(entry.id)} "${named(entry.romaji ?? entry.english)}"`);
  return entry;
}
