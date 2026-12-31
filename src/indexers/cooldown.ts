/**
 * The Cooldown: whether an indexer may be asked now, and what its answers say about that. The door (door.ts) asks
 * `mayAsk` before every request to a saved indexer and tells `answered` every answer to one.
 *
 * An indexer that refuses rests: for as long as it says, 10 s for its protection's browser check, 60 minutes for a daily
 * limit (searches or downloads only, whichever was refused), else its own cooldown minutes, or 1, 5, 15, then 30. After a
 * daily limit's 60 minutes one real request is let through: refused, another 60; answered, open. One that refuses the key
 * is not asked until a new key is saved or a test search passes. Nothing is asked here by itself.
 *
 * Kept in indexer-state.json (state.ts), of the indexer's own words only why it refused the key, with every saved key taken
 * out. The user's own daily
 * limits rest here too (`rest`): they are no refusal, and no answer ends them.
 */
import { STREAM_LINK_TTL_SECONDS } from '../config/fixedValues.js';
import { configData } from '../config/schema.js';
import { formsOf } from '../utils/appLog.js';
import type { RequestKind } from './door.js';
import { rateLimitsOf } from './rateLimits.js';
import { cleanIndexerWords, isSuccess, wordsOf, type IndexerReply } from './reply.js';
import { memoryPart, statePart } from './state.js';

/** `why`, in words, is the failure the caller gets when the request may not go. */
export type MayAsk = { go: true } | { go: false; why: string };

/** What rests apart when a day's limit is reached. */
export type RestKind = 'search' | 'grab';

/** A rest by the user's own daily limit: when it began (ms, absent in older files), until when (ms), and why. */
export interface OwnRest { since?: number; until: number; why: string }

/** asked: it said for how long; daily: its daily limit; busy: it said neither. `probe`: after Try now, one real download proves whether downloads are open. */
type Cause = 'asked' | 'protection' | 'daily' | 'busy';
interface Rest { since: number; until: number; cause: Cause; probe?: true }

interface Entry {
  /** The whole indexer rests, or one kind of request only. A rest that is over stays until an answer ends it. */
  all?: Rest;
  search?: Rest;
  grab?: Rest;
  own?: { search?: OwnRest; grab?: OwnRest };
  /** When it refused the key, and why in its own words, when it said. */
  keyRefused?: number;
  keyWords?: string;
  /** Refusals that named no time, since the last good answer. */
  inARow?: number;
  /** When its daily limit was last seen to be open again. */
  lastReset?: number;
  /** When the last rest that an answer took away was over. */
  restEnded?: number;
}

/** How an indexer stands, for the pages. */
export type Standing = { lastReset?: number } & (
  | { is: 'open' }
  | { is: 'key refused'; words?: string }
  /** `until` absent: the time is over, and the next real request of that kind shows whether it is open. */
  | { is: 'resting'; why: string; only?: RestKind; until?: number; own?: true });

const SECOND = 1000, MINUTE = 60 * SECOND, DAY = 24 * 60 * MINUTE;
const PROTECTION_MS = 10 * SECOND;
const DAILY_MS = 60 * MINUTE;
const STEPS_MIN = [1, 5, 15, 30];
/** The longest rest an indexer's own words or header can ask for, and the longest the user's own Cooldown minutes can set. */
const ASKED_LONGEST_MS = 2 * DAY;
const LONGEST_MS = 31 * DAY;
const boundOf = (cause: Cause): number =>
  cause === 'asked' ? ASKED_LONGEST_MS : cause === 'protection' ? PROTECTION_MS : cause === 'daily' ? DAILY_MS : LONGEST_MS;
/** The most of its words about a refused key that is kept. */
const KEY_WORDS_MAX = 160;

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const timeOf = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 8e15 ? v : undefined);

/** Holds a rest that seems to begin after `now` to at most its own length from `now`, and any rest to `maxMs`. */
function clampSpan<T extends { since?: number; until: number }>(rest: T, now: number, maxMs: number): T {
  const since = rest.since ?? Math.min(now, rest.until);
  if (since > now) {
    const length = Math.min(Math.max(0, rest.until - since), maxMs);
    return { ...rest, since: now, until: now + length };
  }
  const maxUntil = now + maxMs;
  if (rest.until > maxUntil) return { ...rest, since, until: maxUntil };
  return rest.since === undefined ? { ...rest, since } : rest;
}

function restOf(v: unknown): Rest | undefined {
  if (!isObject(v)) return undefined;
  const since = timeOf(v.since), until = timeOf(v.until), cause = v.cause as Cause;
  if (!since || !until || !['asked', 'protection', 'daily', 'busy'].includes(cause)) return undefined;
  return clampSpan({ since, until, cause, ...(v.probe === true ? { probe: true as const } : {}) }, Date.now(), boundOf(cause));
}

function ownOf(v: unknown): OwnRest | undefined {
  if (!isObject(v)) return undefined;
  const until = timeOf(v.until);
  if (!until || typeof v.why !== 'string') return undefined;
  const why = cleanIndexerWords(v.why, { maxChars: 200, unescape: false });
  if (!why) return undefined;
  return clampSpan({ since: timeOf(v.since), until, why }, Date.now(), LONGEST_MS);
}

/** Whether a rest lasts yet (after any clock step back has been rebased by `rebased`). */
const lasts = (rest: Rest, now: number) => now < rest.until;

/** Without the fields that hold nothing; undefined when none is left. */
function tidy(entry: Entry): Entry | undefined {
  const { own, ...rest } = entry;
  const fields = Object.entries({ ...rest, own: own?.search || own?.grab ? own : undefined }).filter(([, v]) => v !== undefined && v !== 0);
  return fields.length ? Object.fromEntries(fields) as Entry : undefined;
}

const state = statePart<Entry>('cooldowns', saved => (isObject(saved) ? tidy({
  all: restOf(saved.all), search: restOf(saved.search), grab: restOf(saved.grab),
  own: isObject(saved.own) ? { search: ownOf(saved.own.search), grab: ownOf(saved.own.grab) } : undefined,
  keyRefused: timeOf(saved.keyRefused),
  keyWords: typeof saved.keyWords === 'string' ? cleanIndexerWords(saved.keyWords, { maxChars: KEY_WORDS_MAX, unescape: false }) || undefined : undefined,
  inARow: timeOf(saved.inARow), lastReset: timeOf(saved.lastReset),
  restEnded: timeOf(saved.restEnded),
}) : undefined));

// --------------------------------------------------------------------------- What an answer says

type Said = { what: 'good' | 'other' | 'key' } | { what: 'rest'; cause: Cause; ms?: number; kindOnly: boolean };

const RETRY_IN = /\b(?:retry|try again)\s+(?:in|after)\s+(\d{1,9})\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i;
const PROTECTION_PAGE = /just a moment/i;
const DAILY = /\bdaily\b[^.]{0,40}\blimit|\blimit\b[^.]{0,40}\b(?:daily|per day)\b/i;

/** "(1000/1000)": all of it used. */
function allUsed(words: string): boolean {
  const m = /\((\d{1,9})\s*\/\s*(\d{1,9})\)/.exec(words);
  return m !== null && Number(m[2]) > 0 && Number(m[1]) >= Number(m[2]);
}

/** How long it asks to be left alone (ms), undefined when it names no time. */
function timeNamed(reply: IndexerReply, words: string): number | undefined {
  const header = reply.status === 429 || reply.status === 503 ? reply.headers.get('retry-after')?.trim() : undefined;
  const ms = !header ? 0 : /^\d+$/.test(header) ? Number(header) * SECOND : Date.parse(header) - Date.now();
  if (ms > 0) return ms;
  const said = RETRY_IN.exec(words);
  if (!said) return undefined;
  const unit = { s: SECOND, m: MINUTE, h: 60 * MINUTE }[said[2][0].toLowerCase() as 's' | 'm' | 'h'];
  return Number(said[1]) * unit || undefined;
}

function whatItSays(reply: IndexerReply): Said {
  const { status, error } = reply;
  if (isSuccess(status) && !error) return { what: 'good' };
  const busy = status === 429 || status === 503, noEntry = status === 401 || status === 403;
  if (!error && !busy && !noEntry) return { what: 'other' };
  const words = wordsOf(reply);
  const keyCode = error?.code === '100' || error?.code === '101';
  const daily = !keyCode && (error?.code === '500' || error?.code === '501' || DAILY.test(words) || allUsed(words) || /\brequest limit reached\b/i.test(words));
  const ms = busy || error ? timeNamed(reply, words) : undefined;
  // "Request limit reached, retry in 30 minutes" can be a minute's limit: only a day's or the downloads' own leaves the other kind going.
  if (ms) return { what: 'rest', cause: 'asked', ms, kindOnly: error?.code === '501' || DAILY.test(words) || allUsed(words) };
  if ((busy || status === 403) && (PROTECTION_PAGE.test(words) || reply.headers.get('cf-mitigated') === 'challenge')) {
    return { what: 'rest', cause: 'protection', kindOnly: false };
  }
  if (daily) return { what: 'rest', cause: 'daily', kindOnly: true };
  if (busy) return { what: 'rest', cause: 'busy', kindOnly: false };
  if (noEntry || keyCode) return { what: 'key' };
  return { what: 'other' };
}

// --------------------------------------------------------------------------- The Cooldown

const WHY: Record<Exclude<Cause, 'daily'>, string> = {
  asked: 'It asked to be left alone for a while',
  protection: 'Its protection against robots stopped a request',
  busy: 'It says it gets too many requests',
};
const whyOf = (cause: Cause, kind: RestKind) =>
  (cause === 'daily' ? `Its daily limit for ${kind === 'grab' ? 'downloads' : 'searches'} is reached` : WHY[cause]);
const KEY_REFUSED = 'it refused the API key, and is asked again once a new key is saved or Retry is clicked';

const lasting = (ms: number) => (ms < 2 * MINUTE ? `${Math.ceil(ms / SECOND)} s` : ms < 120 * MINUTE ? `${Math.ceil(ms / MINUTE)} minutes` : `${Math.ceil(ms / (60 * MINUTE))} hours`);
const no = (indexer: string, why: string): MayAsk => ({ go: false, why: `${indexer} was not asked: ${why}` });
const restsWhy = (why: string, until: number) => `${why[0].toLowerCase()}${why.slice(1)} (resting for ${lasting(until - Date.now())} more)`;

/** The one real request let through after a daily limit's 60 minutes, by indexer and kind. */
const tried = new Map<string, object>();
const triedKey = (indexer: string, kind: RequestKind) => `${indexer}\u0000${kind}`;

/** Requests that wait for a turn, told when their indexer refuses. */
const waiting = new Map<string, Set<() => void>>();

/** The keys an indexer had before, while any list or link made with them can still be used, and when the last changed. */
const OLD_KEY_TTL_MS = STREAM_LINK_TTL_SECONDS * SECOND;
const oldKeys = memoryPart<{ keys: Map<string, number>; at: number }>('oldKeys');

function liveOldKeys(indexer: string, now: number): { keys: Map<string, number>; at: number } | undefined {
  const old = oldKeys.get(indexer);
  if (!old) return undefined;
  for (const [key, changedAt] of old.keys) if (now - changedAt > OLD_KEY_TTL_MS) old.keys.delete(key);
  if (old.keys.size === 0 && now - old.at > OLD_KEY_TTL_MS) {
    oldKeys.delete(indexer);
    return undefined;
  }
  return old;
}

const cooldownMinutes = (indexer: string) => rateLimitsOf(configData.indexers.find(i => i.name === indexer)?.rateLimits).cooldownMinutes;

function keep(indexer: string, entry: Entry): void {
  state.set(indexer, tidy(entry));
}

/** The entry as it stands at `now`, rebasing any rest whose start lies ahead of a clock set back. */
function rebased(indexer: string, now: number): Entry | undefined {
  const entry = state.get(indexer);
  if (!entry) return undefined;
  const all = entry.all && clampSpan(entry.all, now, boundOf(entry.all.cause));
  const search = entry.search && clampSpan(entry.search, now, boundOf(entry.search.cause));
  const grab = entry.grab && clampSpan(entry.grab, now, boundOf(entry.grab.cause));
  const ownSearch = entry.own?.search && clampSpan(entry.own.search, now, LONGEST_MS);
  const ownGrab = entry.own?.grab && clampSpan(entry.own.grab, now, LONGEST_MS);
  if (all === entry.all && search === entry.search && grab === entry.grab
    && ownSearch === entry.own?.search && ownGrab === entry.own?.grab) return entry;
  const next: Entry = { ...entry, all, search, grab, own: ownSearch || ownGrab ? { search: ownSearch, grab: ownGrab } : undefined };
  keep(indexer, next);
  return next;
}

function refusedKey(indexer: string, reply: IndexerReply, sentAt: number, url: string | undefined, params: Record<string, unknown> | undefined, finalUrl?: string): void {
  const now = Date.now();
  const old = liveOldKeys(indexer, now);
  if (old && ((sentAt <= old.at && now - old.at <= OLD_KEY_TTL_MS) || (url && [...old.keys.keys()].some(key => formsOf(key).some(form => url.includes(form)))))) return;
  const entry = state.get(indexer) ?? {};
  if (entry.keyRefused) return;
  console.warn(`🔑 ${indexer} refused the API key: not asked until a new key is saved or Retry is clicked`);
  const said = cleanIndexerWords(reply.error?.description ?? '', { url, finalUrl, params, maxChars: KEY_WORDS_MAX });
  keep(indexer, { ...entry, keyRefused: now, keyWords: said || undefined });
}

function refused(indexer: string, kind: RequestKind, said: Extract<Said, { what: 'rest' }>, sentAt: number): void {
  const now = Date.now();
  const entry = rebased(indexer, now) ?? {};
  const restKind: RestKind = kind === 'grab' ? 'grab' : 'search';
  const slot = said.kindOnly ? restKind : 'all';
  const before = entry[slot];
  // Sent before the rest began: the same refusal again, unless it names a longer time.
  const late = before !== undefined && sentAt <= before.since;
  if (late && said.cause !== 'asked') return;
  const inARow = entry.inARow ?? 0;
  const ms = said.cause === 'asked' ? said.ms! : said.cause === 'protection' ? PROTECTION_MS : said.cause === 'daily' ? DAILY_MS
    : (cooldownMinutes(indexer) ?? STEPS_MIN[Math.min(inARow, STEPS_MIN.length - 1)]) * MINUTE;
  const until = now + Math.min(ms, boundOf(said.cause));
  const longer = !before || until > before.until;
  if (late && !longer) return;
  const rest: Rest = { since: late ? before.since : now, until: longer ? until : before.until, cause: longer ? said.cause : before.cause };
  keep(indexer, { ...entry, [slot]: rest, inARow: said.cause === 'busy' ? inARow + 1 : inARow });
  if (longer) console.warn(`🧊 ${indexer} rests for ${lasting(until - now)}${said.kindOnly ? `, for ${restKind === 'grab' ? 'downloads' : 'searches'} only` : ''}: ${whyOf(said.cause, restKind)}`);
}

/** When the last of these rests, which an answer takes away now, was over: `restEnded`. */
function endOf(entry: Entry, now: number, ...rests: (Rest | undefined)[]): number | undefined {
  return Math.max(entry.restEnded ?? 0, ...rests.flatMap(r => (r ? [Math.min(r.until, now)] : []))) || undefined;
}

/** A search or a download was answered: what it was refused before is over. */
function answeredWell(indexer: string, kind: RestKind, sentAt: number): void {
  const entry = state.get(indexer);
  if (!entry) return;
  const next = { ...entry };
  if (entry.all && sentAt > entry.all.since) { next.all = undefined; next.inARow = 0; }
  const kindRest = entry[kind];
  if (kindRest && sentAt > kindRest.since) {
    next[kind] = undefined;
    if (kindRest.cause === 'daily') next.lastReset = Date.now();
  }
  if (next.all === entry.all && next[kind] === kindRest) return;
  next.restEnded = endOf(entry, Date.now(), next.all ? undefined : entry.all, next[kind] ? undefined : kindRest);
  console.log(`🧊 ${indexer} answers again`);
  keep(indexer, next);
}

/** In an object, so that a test can put another in its place. */
export const cooldown = {
  /**
   * `request`: the request itself, any object, the same at every ask of it, so that the one let through after a daily
   * limit is known again; `ended` lets go of it. `hasTurn`: its turn in the line came, so the user's own daily limit has
   * counted it already. `claim`: whether to claim the single-probe slot for a daily limit (false while only checking
   * before entering the line, true when its turn is granted).
   */
  mayAsk(indexer: string, kind: RequestKind, request: object = {}, hasTurn = false, claim = true): MayAsk {
    // A test search is what the user asks for: Try now, Retry, a new key.
    const now = Date.now();
    const entry = kind === 'test' ? undefined : rebased(indexer, now);
    if (!entry) return { go: true };
    if (entry.keyRefused) return no(indexer, KEY_REFUSED);
    if (entry.all && lasts(entry.all, now)) return no(indexer, restsWhy(whyOf(entry.all.cause, 'search'), entry.all.until));
    // The capabilities prove nothing, so they wait for whatever rests.
    for (const k of kind === 'caps' ? ['search', 'grab'] as const : [kind as RestKind]) {
      const own = hasTurn ? undefined : entry.own?.[k];
      if (own && now < own.until) return no(indexer, restsWhy(own.why, own.until));
      const rest = entry[k];
      if (!rest) continue;
      if (lasts(rest, now)) return no(indexer, restsWhy(whyOf(rest.cause, k), rest.until));
      if (rest.cause !== 'daily' && !rest.probe) continue;
      const one = tried.get(triedKey(indexer, k));
      if (kind === 'caps' || (one && one !== request)) return no(indexer, 'its daily limit was reached, and one request at a time shows whether it is open again');
      if (claim) tried.set(triedKey(indexer, k), request);
    }
    return { go: true };
  },

  /** Every answer, good ones too. `sentAt`: when its request was sent (ms), as several can be under way at a refusal. */
  answered(indexer: string, kind: RequestKind, reply: IndexerReply, sentAt: number, url?: string, params?: Record<string, unknown>, finalUrl?: string): void {
    const said = whatItSays(reply);
    if (said.what === 'good') {
      if (kind === 'test') cooldown.passedTest(indexer);
      else if (kind !== 'caps') answeredWell(indexer, kind, sentAt);
    } else if (said.what === 'key') refusedKey(indexer, reply, sentAt, url, params, finalUrl);
    else if (said.what === 'rest') refused(indexer, kind, said, sentAt);
    if (said.what === 'key' || said.what === 'rest') for (const tell of [...waiting.get(indexer) ?? []]) tell();
  },

  /** The request is over, answered or not, or was never sent. */
  ended(indexer: string, kind: RequestKind, request: object): void {
    if (tried.get(triedKey(indexer, kind)) === request) tried.delete(triedKey(indexer, kind));
  },

  /** `tell` is called at each refusal of the indexer, until the returned function is. */
  onRefusal(indexer: string, tell: () => void): () => void {
    const told = waiting.get(indexer) ?? new Set();
    waiting.set(indexer, told.add(tell));
    return () => { told.delete(tell); if (told.size === 0 && waiting.get(indexer) === told) waiting.delete(indexer); };
  },

  /** The user's own daily limit is reached: that kind rests until `until` (ms). Calling it again replaces it, and
   *  changes nothing when it says the same. */
  rest(indexer: string, { kind, since, until, why }: { kind: RestKind } & OwnRest): void {
    const now = Date.now();
    const entry = rebased(indexer, now) ?? {};
    const its = entry.own?.[kind];
    if (its && its.until === until && its.why === why) return;
    keep(indexer, { ...entry, own: { ...entry.own, [kind]: clampSpan({ since: since ?? now, until, why }, now, LONGEST_MS) } });
  },

  /** The user's own daily limit was raised or taken away: its rest is over. */
  endRest(indexer: string, kind: RestKind): void {
    const entry = state.get(indexer);
    if (entry?.own?.[kind]) keep(indexer, { ...entry, own: { ...entry.own, [kind]: undefined } });
  },

  /**
   * A test search with the saved key was answered: the indexer is open for searches. It says nothing of downloads, so an
   * active download-only rest stays in single-probe mode for the next real download to prove whether downloads are open.
   */
  passedTest(indexer: string): void {
    const entry = state.get(indexer);
    if (!entry) return;
    const { grab } = entry, now = Date.now();
    const nextGrab: Rest | undefined = grab?.cause === 'daily'
      ? { ...grab, until: Math.min(grab.until, now) }
      : grab && lasts(grab, now) ? { ...grab, until: Math.min(grab.until, now), probe: true } : undefined;
    keep(indexer, {
      own: entry.own,
      grab: nextGrab,
      lastReset: entry.search?.cause === 'daily' ? now : entry.lastReset,
      restEnded: endOf(entry, now, entry.all, entry.search, nextGrab ? undefined : grab),
    });
  },

  /** Another key was saved. Refusals of the old one, also by a link in an older list, say nothing of the new one. */
  keyChanged(indexer: string, oldKey: string): void {
    const now = Date.now();
    const current = configData.indexers.find(i => i.name === indexer)?.apiKey;
    const keys = new Map(liveOldKeys(indexer, now)?.keys);
    if (oldKey) keys.set(oldKey, now);
    if (current) keys.delete(current);
    oldKeys.set(indexer, { keys, at: now });
    const entry = state.get(indexer);
    if (entry?.keyRefused) keep(indexer, { ...entry, keyRefused: undefined, keyWords: undefined });
  },

  /** How the indexer stands now: a refused key first, then what keeps it resting the longest. When searches and downloads
   *  both rest, the kind that is back first: then it says how long the other still takes. */
  standing(indexer: string): Standing {
    const now = Date.now();
    const entry = rebased(indexer, now);
    if (!entry) return { is: 'open' };
    const last = entry.lastReset ? { lastReset: entry.lastReset } : {};
    if (entry.keyRefused) return { is: 'key refused', ...(entry.keyWords ? { words: entry.keyWords } : {}), ...last };
    if (entry.all && lasts(entry.all, now)) return { is: 'resting', why: whyOf(entry.all.cause, 'search'), until: entry.all.until, ...last };
    const rests = (['search', 'grab'] as const).flatMap((only): { only: RestKind; why: string; until?: number; own?: true }[] => {
      const rest = entry[only], own = entry.own?.[only];
      return [
        ...(rest && (lasts(rest, now) || rest.cause === 'daily' || rest.probe) ? [{ only, why: whyOf(rest.cause, only), ...(lasts(rest, now) ? { until: rest.until } : {}) }] : []),
        ...(own && now < own.until ? [{ only, why: own.why, until: own.until, own: true as const }] : []),
      ];
    });
    const [longest] = rests.sort((a, b) => (b.until ?? 0) - (a.until ?? 0));
    if (!longest) return { is: 'open', ...last };
    const other = rests.find(r => r.only !== longest.only);
    // One whose time is over is let through to try, so it does not rest beside the one that still does.
    const both = other !== undefined && (other.until !== undefined || longest.until === undefined);
    const top = both && other.until ? other : longest;
    const allOwn = rests.every(r => r.own);
    return {
      is: 'resting',
      why: top.why,
      ...(!both ? { only: top.only } : {}),
      ...(top.until ? { until: top.until } : {}),
      ...(allOwn ? { own: true as const } : {}),
      ...last,
    };
  },

  /** When the active rest(s) blocking searches end (ms), or undefined when none has a known end time. */
  searchRestUntil(indexer: string): number | undefined {
    const now = Date.now();
    const entry = rebased(indexer, now);
    if (!entry || entry.keyRefused) return undefined;
    const ends = [
      ...(entry.all && lasts(entry.all, now) ? [entry.all.until] : []),
      ...(entry.search && lasts(entry.search, now) ? [entry.search.until] : []),
      ...(entry.own?.search && now < entry.own.search.until ? [entry.own.search.until] : []),
    ];
    return ends.length ? Math.max(...ends) : undefined;
  },

  /** When the last rest after a refusal ended or will end (ms): a search that failed before it failed by that refusal. */
  restedUntil(indexer: string): number | undefined {
    const { all, search, grab, restEnded } = state.get(indexer) ?? {};
    const ends = [all, search, grab].flatMap(r => (r ? [r.until] : []));
    if (restEnded && restEnded <= Date.now()) ends.push(restEnded); // else by a clock since set back
    return ends.length ? Math.max(...ends) : undefined;
  },
};
