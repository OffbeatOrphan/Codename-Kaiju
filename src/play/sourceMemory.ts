/**
 * The Source memory: the ready and the dead Sources Codename: Kaiju remembers, behind two
 * operations. `remember(outcome)` keeps what a play learned about a Source (its video is ready, or it is a bad Source); `recall(Source, play context)` says what is remembered of it for that play. The keys, the URL
 * normalising, a dead mark's scope (the Source's, or one episode's), the TTLs and the storage limit live here, and no
 * caller composes a key: the list entry, the Walk and the prepare all go through these two, so a Source remembered as
 * one play makes it is found again as another asks for it, for every episode, dated or not.
 *
 * Saved to `config/healthy-nzbs.json` (ready) and `config/dead-nzbs.json` (dead), in one fixed layout,
 * so a saved memory loads across builds. A dead mark is keyed by the Source, and names the Backend it was written under
 * (`backend`): one from before 0.9.0 that only says what AltMount could not play is dropped on load.
 *
 * Releases: a Source given with its Release's `sources` is the Release. A dead mark on it is
 * written on every one of its Sources, and a Release is dead when one of them carries a mark of the Release's, so a bad
 * upload is not tried again from another indexer, a mark written before the upload was found there included. A link
 * the indexer took down (a 404 or code 300, LinkGoneError), or a hole in that indexer's NZB, is that indexer's own
 * (`linkOnly`): it marks that Source alone, and the Release is dead by it only once every Source is marked. A bad NZB is the upload's: the Release's mark.
 */

import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { StreamData, ReleaseSource } from './types.js';
import { activeBackendId, BACKEND_ID } from '../backends/types.js';
import { READY_MEMORY_TTL_SECONDS, DEAD_MEMORY_MAX_MB } from '../config/fixedValues.js';
import { episodeOf, type PlayContext } from './playContext.js';
import { pruneIndexerUnavailableMarks, MULTI_EPISODE_BLOCKED_ERROR } from './utils.js';
import { withoutBracedPasswords } from '../utils/appLog.js';
import { replaceFile } from '../utils/replaceFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const READY_CACHE_FILE = path.join(__dirname, '..', '..', 'config', 'healthy-nzbs.json');
const DEAD_NZB_CACHE_FILE = path.join(__dirname, '..', '..', 'config', 'dead-nzbs.json');

/** A Source as the memory knows it: its link and release name, and what a dead mark records with it. */
export interface RememberedSource {
  nzbUrl: string;
  title: string;
  indexerName?: string;
  /** Video bytes when known, else the indexer's NZB bytes: shown with a dead mark. */
  size?: number;
  isSeasonPack?: boolean;
  /** The Release's Sources, one per indexer. Absent: the Source is its own Release. */
  sources?: ReleaseSource[];
}

/** A Release's Sources: its `sources`, or the Source alone. */
export function sourcesOf<T extends { nzbUrl: string; title: string; indexerName?: string }>(release: T & { sources?: ReleaseSource[] }): (T | ReleaseSource)[] {
  return release.sources?.length ? release.sources : [release];
}

/** What a play learned about a Source. */
export type Outcome =
  /** The Backend made the Source's video for the play's episode and its first byte served. */
  | { source: RememberedSource; play?: PlayContext; ready: StreamData }
  /**
   * A bad Source. With `everyEpisode` the mark is the Source's whatever is played of it (a link the indexer
   * says is gone, a check that blocked the whole Source). Otherwise it is the play's episode's, unless a season pack
   * fails whole before any episode of it was ever ready: then the pack is marked dead, so its siblings drop out of lists.
   */
  | { source: RememberedSource; play?: PlayContext; dead: Error; everyEpisode?: boolean; linkOnly?: boolean };

/** What the memory holds for a Source as a play asks for it. */
export interface Recalled {
  /** The video the Backend made for it, for this play's episode. */
  ready?: StreamData;
  /** Why it is a bad Source, for every episode or for this play's. */
  dead?: Error;
  /** Dead only because each of its Sources is, by a mark of its own indexer's (`linkOnly`): a copy on another indexer
   *  may still play. */
  onIndexersOnly?: true;
}

// ── Keys ──────────────────────────────────────────────────────────────
// Ready: `<url>::<title>`, plus `:<episode pattern>` for an episode. Dead: `<url>`, plus `::<episode pattern>` for a
// mark of one episode. The episode pattern is the play's SxxExx (episodeOf), never the file pattern, which for a dated
// episode also names its aired date (written under one and read under the other, a ready Source was never found).

const SECRET_QUERY_PARAM = /^(?:password|pass|passwd|pwd|api_?key|download_?key|passkey|rsskey|key|token|auth|secret|pin|r|i|user|username|u|login)$/i;
const SAFE_ITEM_PARAM = /^(?:t|id|guid|nzbid|n|cat|season|ep)$/i;

/** Collapse `.nzb&` malformation and scrub URL logins, `{{password}}`, and query secrets before persisting cache keys. */
function normalizeUrl(url: string): string {
  const unbraced = withoutBracedPasswords(url.replace(/\.nzb&/, '.nzb?')).split('#')[0];
  const noLogin = unbraced.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]+@/i, '$1');
  const qIdx = noLogin.search(/[?&]/);
  if (qIdx < 0) return noLogin;
  const basePath = noLogin.slice(0, qIdx);
  const rawPairs = noLogin.slice(qIdx + 1).split('&').filter(Boolean);
  const kept: string[] = [];
  for (const pair of rawPairs) {
    const eq = pair.indexOf('=');
    const rawKey = eq < 0 ? pair : pair.slice(0, eq);
    const rawVal = eq < 0 ? '' : pair.slice(eq + 1);
    let key = rawKey;
    try { key = decodeURIComponent(rawKey); } catch {}
    if (SECRET_QUERY_PARAM.test(key)) continue;
    if (SAFE_ITEM_PARAM.test(key)) {
      kept.push(eq < 0 ? rawKey : `${rawKey}=${rawVal}`);
    } else {
      const digest = crypto.createHash('sha256').update(rawVal).digest('hex').slice(0, 16);
      kept.push(`${rawKey}=~${digest}`);
    }
  }
  return kept.length > 0 ? `${basePath}?${kept.join('&')}` : basePath;
}

const cleanTitle = (title: string): string => withoutBracedPasswords(title);

const episodePatternOf = (play: PlayContext | undefined): string | undefined => episodeOf(play).episodePattern;
const readyKey = (nzbUrl: string, title: string, episodePattern?: string): string =>
  `${normalizeUrl(nzbUrl)}::${cleanTitle(title)}` + (episodePattern ? `:${episodePattern}` : '');
const deadKey = (nzbUrl: string, episodePattern?: string): string =>
  episodePattern ? `${normalizeUrl(nzbUrl)}::${episodePattern}` : normalizeUrl(nzbUrl);

/** A Source as a play asks for it, as one string: what the in-flight prepares and the Stremio dedup are keyed by,
 *  so they name a Source the way the memory does. */
export function keyOf(source: { nzbUrl: string; title: string }, play?: PlayContext): string {
  return readyKey(source.nzbUrl, source.title, episodePatternOf(play));
}

/** Matches the trailing episode-pattern suffix on a ready key: the SxxExx forms (":S04E08", ":S04[. _-]?E08",
 *  the multi-episode regex) and the chain-aware ":(?:…|date)" form. The latter contains literal colons from `(?:`
 *  groups, so it anchors on the suffix's start (`:(?:` or `:S\d\d` and a separator), not `:S\d\d` alone. */
const EPISODE_PATTERN_SUFFIX_RE = /:(?:\(\?:|S\d{2}(?:[. _\-\[(]|E\d))[\s\S]*$/;

/** The release name in a ready key. */
function titleOfKey(key: string): string {
  const separatorIdx = key.indexOf('::');
  if (separatorIdx === -1) return key;
  return key.substring(separatorIdx + 2).replace(EPISODE_PATTERN_SUFFIX_RE, '');
}

// ── State ─────────────────────────────────────────────────────────────

interface ReadyEntry { data: StreamData; indexerName?: string; createdAt: number; expiresAt: number; backend?: string }
/** A dead mark. `linkOnly`: one indexer's Source's own (its link taken down, a hole in its NZB), not the Release's.
 *  `backend`: the Backend it was written under; none on a mark from before 0.9.0. */
interface DeadNzbEntry { title: string; indexerName?: string; size?: number; error: Error; linkOnly?: boolean; createdAt: number; expiresAt: number; backend?: string }
const readyCache = new Map<string, ReadyEntry>();
const deadMarks = new Map<string, DeadNzbEntry>();

/** Ready entries only count when the active Backend made them: saved entries another Backend made, and untagged ones
 *  from before Backends existed, are never served (a stale link). */
const isActiveBackendEntry = (e: ReadyEntry): boolean => e.backend === activeBackendId();
const isTimeoutMark = (e: DeadNzbEntry): boolean => (e.error as { isTimeout?: boolean }).isTimeout === true;
const isEpisodeMark = (e: DeadNzbEntry): boolean => (e.error as { isEpisodeSpecific?: boolean }).isEpisodeSpecific === true;

// ── Fixed limits ───────────────────────────────────────────────

/** A ready Source is remembered for a fixed time; a dead mark never expires by time, the storage limit bounds them. */
export function getReadyTTLMs(): number {
  return READY_MEMORY_TTL_SECONDS * 1000;
}
export function getDeadTTLMs(): number {
  return Infinity;
}

function readySize(): number {
  let total = 0;
  for (const [key, value] of readyCache.entries()) total += key.length + JSON.stringify(value).length;
  return total;
}
/** Error properties are non-enumerable, so a dead entry is sized by its fields. */
function deadSize(): number {
  let total = 0;
  for (const [key, entry] of deadMarks.entries()) {
    total += key.length + (entry.title?.length ?? 0) + (entry.indexerName?.length ?? 0) + (entry.error.message?.length ?? 0) + 50;
  }
  return total;
}

/** FIFO-evict the oldest entries until the cache is under the given MB limit. */
function enforceStorageLimit(cache: Map<string, unknown>, sizeFn: () => number, maxMB: number): void {
  const maxBytes = maxMB * 1024 * 1024;
  while (sizeFn() > maxBytes && cache.size > 0) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
    else break;
  }
}
const limitDead = () => enforceStorageLimit(deadMarks, deadSize, DEAD_MEMORY_MAX_MB);

// ── Disk ──────────────────────────────────────────────────────────────

interface SerializedDeadEntry {
  title?: string;
  indexerName?: string;
  size?: number;
  // isNzbdavFailure: the flag's older name in saved dead marks; read on load, never written. isLinkOnly: where older
  // marks kept `linkOnly`; read on load, never written.
  error: { message: string; isBadSource?: boolean; isNzbdavFailure?: boolean; isTimeout?: boolean; isEpisodeSpecific?: boolean; isLinkOnly?: boolean };
  linkOnly?: boolean;
  createdAt?: number;
  expiresAt: number;
  backend?: string;
}

/** What a grab says of a link the indexer took down or an NZB that is none: true whatever Backend plays it. */
const BAD_GRAB_WORDS = /Failed to download NZB from .+: 404\b|\(code 300\)|Invalid NZB\b/;
/** How a dead mark starts when the checks, Unscramble or the Backends from before 0.9.0 wrote it. */
const RETIRED_WORDS = /^(?:Health check: |Play-time check: |Gate: |Unscramble |Unravel |AltMount |Video file (?:not servable|no longer available)\b)/;

/**
 * True for a saved mark that says only what AltMount, or a check made for it, could not play. The Yamata Reactor plays
 * much of that (RAR4, encrypted, cut in pieces), so the mark is dropped when it loads. A mark this Backend wrote stays,
 * and so does one for a link that is gone or a bad NZB.
 */
function isRetiredBackendMark(entry: SerializedDeadEntry): boolean {
  const message = entry.error?.message ?? '';
  return entry.backend !== BACKEND_ID && RETIRED_WORDS.test(message) && !BAD_GRAB_WORDS.test(message);
}

/** How a dead mark starts when an indexer took its link down (LinkGoneError's words, nzbGrab.ts). */
const GONE_LINK_WORDS = /^(?:Failed to download NZB from .+: 4\d\d\b|Indexer says the NZB is gone \(code 300\))/;

/**
 * True for a saved mark of a whole Release that only says one indexer's link is gone: up to 0.9.3 a clicked entry left
 * one on every Source. It loads as that Source's alone (`linkOnly`), as such a mark is written now, so a copy on another
 * indexer is not dead with it. No other whole mark starts with these words.
 */
function isGoneLinkOfRelease(entry: SerializedDeadEntry): boolean {
  return entry.linkOnly !== true && entry.error.isLinkOnly !== true && GONE_LINK_WORDS.test(entry.error.message);
}

/** A saved key with its URL and title parts normalised as the keys are now. */
function normalizeSavedKey(key: string): string {
  const sepIdx = key.indexOf('::');
  return sepIdx === -1 ? normalizeUrl(key) : `${normalizeUrl(key.substring(0, sepIdx))}::${withoutBracedPasswords(key.substring(sepIdx + 2))}`;
}

function loadFromDisk(): void {
  const now = Date.now();
  try {
    const raw = JSON.parse(fs.readFileSync(READY_CACHE_FILE, 'utf-8')) as Record<string, ReadyEntry>;
    for (const [key, entry] of Object.entries(raw)) {
      const expiresAt = entry.expiresAt || Infinity;
      if (expiresAt > now) readyCache.set(normalizeSavedKey(key), { ...entry, createdAt: entry.createdAt || now, expiresAt });
    }
    if (readyCache.size) console.log(`💾 Loaded ${readyCache.size} ready streams from disk`);
  } catch {}
  try {
    const stored = JSON.parse(fs.readFileSync(DEAD_NZB_CACHE_FILE, 'utf-8')) as Record<string, SerializedDeadEntry>;
    const { kept: raw, dropped } = pruneIndexerUnavailableMarks(stored);
    let retired = 0;
    let goneLinks = 0;
    for (const [key, entry] of Object.entries(raw)) {
      if (isRetiredBackendMark(entry)) { retired++; continue; }
      const expiresAt = entry.expiresAt || Infinity;
      if (expiresAt <= now) continue;
      const error = new Error(entry.error.message);
      (error as any).isBadSource = entry.error.isBadSource ?? entry.error.isNzbdavFailure ?? false;
      (error as any).isTimeout = entry.error.isTimeout ?? false;
      const goneLink = isGoneLinkOfRelease(entry);
      if (goneLink) goneLinks++;
      const linkOnly = goneLink || entry.linkOnly === true || entry.error.isLinkOnly === true ? { linkOnly: true } : {};
      const backend = entry.backend ? { backend: entry.backend } : {};
      // A saved episode-keyed mark may say isEpisodeSpecific=false, which would make it a
      // ban of the whole Source: any of the stored flag, the key's shape or the old multi-episode message makes a
      // mark the episode's. `||` is required: ?? would stop at the false boolean.
      (error as any).isEpisodeSpecific = entry.error.isEpisodeSpecific === true || key.includes('::') || entry.error.message === MULTI_EPISODE_BLOCKED_ERROR;
      if (entry.title) {
        // Key is url or url::episodePattern, the title in the entry.
        deadMarks.set(normalizeSavedKey(key), { title: cleanTitle(entry.title), indexerName: entry.indexerName, size: entry.size, error, ...linkOnly, ...backend, createdAt: entry.createdAt || now, expiresAt });
      } else {
        // Oldest layout: key is url::title or url::title:episodePattern.
        const title = cleanTitle(titleOfKey(key));
        const url = key.substring(0, key.indexOf('::'));
        const afterSep = key.substring(key.indexOf('::') + 2);
        const epMatch = afterSep.match(/:S\d+(?:[\[(. _-]|E\d)/);
        const episodePattern = epMatch ? afterSep.substring(epMatch.index! + 1) : undefined;
        deadMarks.set(deadKey(url, episodePattern), { title, indexerName: entry.indexerName, size: entry.size, error, ...linkOnly, ...backend, createdAt: entry.createdAt || now, expiresAt });
      }
    }
    if (deadMarks.size) console.log(`💾 Loaded ${deadMarks.size} dead marks from disk`);
    if (dropped.length) console.log(`🧹 Dropped ${dropped.length} dead mark(s) caused by an unavailable indexer, not a bad Source`);
    if (retired) console.log(`🧹 Dropped ${retired} dead mark(s) from before 0.9.0: the Yamata Reactor checks those Sources again`);
    if (goneLinks) console.log(`🧹 Corrected ${goneLinks} dead mark(s) for a link one indexer took down: the Release may still play from another indexer`);
    if (dropped.length || retired || goneLinks) saveCacheToDisk();
  } catch {}
}

export function saveCacheToDisk(): void {
  const now = Date.now();
  const readyData: Record<string, ReadyEntry> = {};
  for (const [key, entry] of readyCache.entries()) {
    if (entry.expiresAt > now) readyData[key] = { ...entry, expiresAt: Number.isFinite(entry.expiresAt) ? entry.expiresAt : 0 };
  }
  try {
    fs.mkdirSync(path.dirname(READY_CACHE_FILE), { recursive: true });
    replaceFile(READY_CACHE_FILE, JSON.stringify(readyData, null, 2), 0o600);
  } catch {}

  const deadData: Record<string, SerializedDeadEntry> = {};
  for (const [key, entry] of deadMarks.entries()) {
    if (entry.expiresAt <= now) continue;
    deadData[key] = {
      title: entry.title,
      indexerName: entry.indexerName,
      size: entry.size,
      error: {
        message: entry.error.message,
        isBadSource: (entry.error as any).isBadSource ?? false,
        isTimeout: (entry.error as any).isTimeout ?? false,
        isEpisodeSpecific: (entry.error as any).isEpisodeSpecific ?? false,
      },
      ...(entry.linkOnly ? { linkOnly: true } : {}),
      createdAt: entry.createdAt,
      expiresAt: Number.isFinite(entry.expiresAt) ? entry.expiresAt : 0,
      ...(entry.backend ? { backend: entry.backend } : {}),
    };
  }
  try {
    fs.mkdirSync(path.dirname(DEAD_NZB_CACHE_FILE), { recursive: true });
    replaceFile(DEAD_NZB_CACHE_FILE, JSON.stringify(deadData, null, 2), 0o600);
  } catch {}
}

// ── remember / recall ─────────────────────────────────────────────────

/** Whether a season pack failing now fails whole: no episode of it was ever ready. */
function packNeverReady(nzbUrl: string, isSeasonPack?: boolean): boolean {
  if (!isSeasonPack) return false;
  const normalized = normalizeUrl(nzbUrl);
  for (const key of readyCache.keys()) {
    const sepIdx = key.indexOf('::');
    if (sepIdx !== -1 && key.substring(0, sepIdx) === normalized) return false;
  }
  return true;
}

function setDead(key: string, source: RememberedSource, error: Error, linkOnly = false): void {
  const createdAt = Date.now();
  deadMarks.set(key, { title: cleanTitle(source.title), indexerName: source.indexerName, size: source.size, error, ...(linkOnly ? { linkOnly } : {}), createdAt, expiresAt: createdAt + getDeadTTLMs(), backend: activeBackendId() });
  limitDead();
  saveCacheToDisk();
}

/** Keep what a play learned about a Source. A Release's dead mark goes on every one of its Sources. */
export function remember(outcome: Outcome): void {
  const { source, play } = outcome;
  const episodePattern = episodePatternOf(play);
  if ('ready' in outcome) {
    const createdAt = Date.now();
    readyCache.set(readyKey(source.nzbUrl, source.title, episodePattern),
      { data: outcome.ready, indexerName: source.indexerName, createdAt, expiresAt: createdAt + getReadyTTLMs(), backend: activeBackendId() });
    saveCacheToDisk();
    return;
  }
  const error = outcome.dead as Error & { isEpisodeSpecific?: boolean };
  const marked = outcome.linkOnly ? [source] : sourcesOf(source);
  const whole = outcome.everyEpisode === true
    || (error.isEpisodeSpecific !== true && marked.every(s => packNeverReady(s.nzbUrl, source.isSeasonPack)));
  if (!whole && episodePattern) error.isEpisodeSpecific = true; // the mark is this episode's (recall honours it)
  for (const s of marked) {
    const one = { nzbUrl: s.nzbUrl, title: s.title, indexerName: s.indexerName, size: s === source ? source.size : s.size ?? source.size };
    setDead(whole ? deadKey(s.nzbUrl) : deadKey(s.nzbUrl, episodePattern), one, error, outcome.linkOnly === true);
  }
}

/** A live dead mark of the Source for every episode: its bare-URL mark, or a mark under an episode key that is not
 *  the episode's (a pack that failed whole). */
function deadForEveryEpisode(nzbUrl: string, now: number): DeadNzbEntry | undefined {
  const normalized = normalizeUrl(nzbUrl);
  const exact = deadMarks.get(normalized);
  if (exact && exact.expiresAt > now) return exact;
  for (const [key, entry] of deadMarks) {
    if (entry.expiresAt <= now || isEpisodeMark(entry)) continue;
    const sepIdx = key.indexOf('::');
    if (sepIdx !== -1 && normalizeUrl(key.substring(0, sepIdx)) === normalized) return entry;
  }
  return undefined;
}

/** What is remembered of one Source as a play asks for it. */
function recallOne(source: { nzbUrl: string; title: string }, episodePattern: string | undefined, now: number): { ready?: StreamData; mark?: DeadNzbEntry } {
  const ready = readyCache.get(readyKey(source.nzbUrl, source.title, episodePattern));
  const episodeMark = episodePattern ? deadMarks.get(deadKey(source.nzbUrl, episodePattern)) : undefined;
  const mark = (episodeMark && episodeMark.expiresAt > now ? episodeMark : undefined) ?? deadForEveryEpisode(source.nzbUrl, now);
  return {
    ...(ready && ready.expiresAt > now && isActiveBackendEntry(ready) ? { ready: ready.data } : {}),
    ...(mark ? { mark } : {}),
  };
}

/**
 * What is remembered of a Source, or of a Release (given with its `sources`), as a play asks for it. A Release is
 * ready when one of its Sources is, and dead when one carries a mark of the Release's or every one is marked.
 */
export function recall(source: { nzbUrl: string; title: string; sources?: ReleaseSource[] }, play?: PlayContext): Recalled {
  const now = Date.now();
  const episodePattern = episodePatternOf(play);
  const each = sourcesOf(source).map(s => recallOne(s, episodePattern, now));
  const ready = each.find(r => r.ready)?.ready;
  const marks = each.map(r => r.mark);
  const whole = marks.find(m => m && !m.linkOnly)?.error;
  if (whole) return { ...(ready ? { ready } : {}), dead: whole };
  const dead = marks.every(m => m) ? marks[0]?.error : undefined;
  return { ...(ready ? { ready } : {}), ...(dead ? { dead, onIndexersOnly: true as const } : {}) };
}

/** Whether anything is remembered of a Source for any episode (ready, or dead for every episode): the coarse check
 *  the grab counting uses, so one Source is counted once whatever episode is played of it. */
export function isRemembered(nzbUrl: string, title: string): boolean {
  const base = readyKey(nzbUrl, title);
  const now = Date.now();
  for (const [key, entry] of readyCache.entries()) {
    if ((key === base || key.startsWith(base + ':')) && entry.expiresAt > now && isActiveBackendEntry(entry)) return true;
  }
  const dead = deadMarks.get(normalizeUrl(nzbUrl));
  return dead !== undefined && dead.expiresAt > now;
}

/** The release name and indexer of the ready Source whose video is at `videoPath`. */
export function readySourceOf(videoPath: string): { title: string; indexerName?: string } | undefined {
  for (const [key, entry] of readyCache) if (entry.data.videoPath === videoPath) return { title: titleOfKey(key), indexerName: entry.indexerName };
  return undefined;
}

/**
 * Forget the ready Source whose video is at `videoPath` (the Backend no longer serves it). With `markDead` (a 404:
 * the video is gone) it is also remembered dead, for its episode only, so the rest of a season pack still plays; a
 * passing error (5xx) only forgets it. `why`: the mark's words. Returns the forgotten entry's key, or null.
 */
export function evictReadyByVideoPath(videoPath: string, markDead: boolean = true, why = 'Video file no longer available (404)'): string | null {
  for (const [key, entry] of readyCache.entries()) {
    if (entry.data.videoPath !== videoPath) continue;
    readyCache.delete(key);
    const sepIdx = key.indexOf('::');
    if (markDead && sepIdx !== -1) {
      const nzbUrl = key.substring(0, sepIdx);
      const epMatch = key.match(EPISODE_PATTERN_SUFFIX_RE);
      const episodePattern = epMatch ? epMatch[0].substring(1) : undefined;
      const mark = deadKey(nzbUrl, episodePattern);
      if (!deadMarks.has(mark)) {
        const error = new Error(why);
        (error as any).isBadSource = true;
        if (episodePattern) (error as any).isEpisodeSpecific = true;
        setDead(mark, { nzbUrl, title: titleOfKey(key), indexerName: entry.indexerName, size: entry.data.videoSize }, error);
      }
    }
    saveCacheToDisk();
    return key;
  }
  return null;
}

// ── Upkeep and the settings page ──────────────────────────────────────

/** Drop expired entries (saved again when any went). */
export function expireRemembered(): void {
  const now = Date.now();
  let removed = false;
  for (const [key, entry] of readyCache.entries()) if (entry.expiresAt < now) { readyCache.delete(key); removed = true; }
  for (const [key, entry] of deadMarks.entries()) if (entry.expiresAt < now) { deadMarks.delete(key); removed = true; }
  if (removed) saveCacheToDisk();
}

/** Give every entry the fixed TTL from now and apply the storage limit: at startup, for entries saved under the old
 *  settings. */
export function recalculateTTLExpirations(): void {
  const now = Date.now();
  const readyTTL = getReadyTTLMs();
  for (const entry of readyCache.values()) { entry.createdAt = now; entry.expiresAt = now + readyTTL; }
  const deadTTL = getDeadTTLMs();
  for (const entry of deadMarks.values()) { entry.createdAt = now; entry.expiresAt = now + deadTTL; }
  expireRemembered();
  limitDead();
  saveCacheToDisk();
}

/** Clear timed-out marks from memory only (a new search may find them playable). */
export function clearTimeoutEntries(): void {
  for (const [key, entry] of deadMarks) if (isTimeoutMark(entry)) deadMarks.delete(key);
}

export function clearReadyCache(): number {
  const count = readyCache.size;
  readyCache.clear();
  if (count) {
    console.log(`\u{1F9F9} Cleared ${count} ready Sources`);
    saveCacheToDisk();
  }
  return count;
}

export function forgetDeadSources(): number {
  const count = deadMarks.size;
  deadMarks.clear();
  if (count) {
    console.log(`\u{1F9F9} Cleared ${count} dead marks`);
    saveCacheToDisk();
  }
  return count;
}

/** The entries, for the settings page. */
export function getCacheEntries(): {
  ready: { key: string; title: string; indexerName?: string; videoPath: string; videoSize: number; createdAt: number; expiresAt: number }[];
  failed: { key: string; title: string; indexerName?: string; size?: number; error: string; episodePattern?: string; createdAt: number; expiresAt: number }[];
} {
  const now = Date.now();
  const ready = [];
  for (const [key, entry] of readyCache.entries()) {
    if (entry.expiresAt < now || !isActiveBackendEntry(entry)) continue;
    ready.push({ key, title: titleOfKey(key), indexerName: entry.indexerName, videoPath: entry.data.videoPath, videoSize: entry.data.videoSize, createdAt: entry.createdAt, expiresAt: entry.expiresAt });
  }
  const failed = [];
  for (const [key, entry] of deadMarks.entries()) {
    if (entry.expiresAt < now) continue;
    const sepIdx = key.indexOf('::');
    let episodePattern: string | undefined;
    if (sepIdx !== -1 && isEpisodeMark(entry)) {
      const raw = key.substring(sepIdx + 2);
      const m = raw.match(/S(\d+).*?E(\d+)/);
      episodePattern = m ? `S${m[1]}E${m[2]}` : raw;
    }
    failed.push({ key, title: entry.title, indexerName: entry.indexerName, size: entry.size, error: entry.error.message, episodePattern, createdAt: entry.createdAt, expiresAt: entry.expiresAt });
  }
  return { ready, failed };
}

/** Counts and sizes, for the settings page. */
export function memoryStats(): { ready: number; failed: number; readySizeMB: number; deadSizeMB: number } {
  const now = Date.now();
  let ready = 0;
  for (const entry of readyCache.values()) if (entry.expiresAt > now && isActiveBackendEntry(entry)) ready++;
  let failed = 0;
  for (const entry of deadMarks.values()) if (entry.expiresAt > now) failed++;
  const mb = (bytes: number) => Math.round(bytes / 1024 / 1024 * 100) / 100;
  return { ready, failed, readySizeMB: mb(readySize()), deadSizeMB: mb(deadSize()) };
}

loadFromDisk();
recalculateTTLExpirations();
