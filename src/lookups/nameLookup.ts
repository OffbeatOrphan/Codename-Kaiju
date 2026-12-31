/**
 * The name lookup: what TMDB and TVDB (Cinemeta when no key is set) say of an odd name, a name an ID search
 * found under a title that fits none of the title's names.
 *
 * - **another**: the name is exactly another title's main or original name (a film's year at most one off), and no
 *   service gives it for the title asked for, nor any name with the same Latin letters: the Source is dropped.
 * - **asked**: a service gives the name for the title asked for: the Source is sure.
 * - **unsure**: neither, or no answer in time, or it shares only its Latin letters with a name of the title asked for
 *   (`II` and `겨울왕국 II`): it plays last, with a mark.
 */

import axios from 'axios';
import NodeCache from 'node-cache';
import { config } from '../config/index.js';
import { getTvdbToken, tmdbNumberOf } from '../idResolver.js';
import { oddNameQuery, oddNameSaysAnother, type FlowTitle } from '../parsers/searchFlow.js';

/** How long a title's list waits for its odd names' answers: 2 s, so the list is never held up for long. An answer that comes
 *  later is kept for the title's next list. */
export const TITLE_LOOKUP_CAP_MS = 2000;

/** Once one service says a name is another title's, how long the lookup waits for the other: 1.8 s, inside the
 *  title's 2. When the first cannot tell, it waits up to the title's TITLE_LOOKUP_CAP_MS. With one service,
 *  its wait. */
export const SERVICE_WAIT_MS = 1800;

/** How long a service is left out (neither asked nor waited for) once it is down: a minute. */
export const SERVICE_DOWN_MS = 60_000;

/** A service is down at once when a request fails; when it gives no answer in its wait this many times in a row. */
export const SLOW_STRIKES = 3;

/** An odd name to look up: the name before the year (a film) or the episode marker (a show), and the title asked for
 *  with the names Codename: Kaiju knows it by. */
export interface NameQuery {
  name: string;
  kind: 'movie' | 'series';
  /** A film's year as the release names it: another film counts only when its year is at most one off. */
  year?: number;
  /** `imdbId`: its IMDb ID, or what stands for it: a film's TMDB number (`tmdbFilmId`), a show's TVDB one (`tvdb:<id>`). */
  asked: { imdbId: string; names: string[] };
}

/** What the lookup says of an odd name: whose name it is, and which service said so. */
export type NameAnswer =
  | { verdict: 'another'; other: string; service: string }
  | { verdict: 'asked'; name: string; service: string }
  /** `leftovers`: the name and a name of the title asked for are the same only once another script's letters go. */
  | { verdict: 'unsure'; leftovers?: true };

/** The name lookup at its boundary: the real one asks the services; a test hands in a stand-in. */
export interface NameLookup {
  lookUp(query: NameQuery): Promise<NameAnswer>;
}

// --------------------------------------------------------------------------- the services

/** A title a service's search gave: its IDs, its main and original names (those another title is known by), the
 *  other names the answer gives it (aliases, translations: only ever proof for the title asked for), its years. */
interface Found { id: string; imdb?: string[]; names: string[]; also: string[]; years: number[] }

/** The title asked for as a service holds it: its ID there and every name it gives it. When the service finds the
 *  title but its record of names fails, the ID and the name the find gave: the rule still knows the title by its ID,
 *  and the title lookup's own names (`NameQuery.asked`) still keep a name of it. A failed find says nothing. */
interface AskedThere { id?: string; names: string[] }

interface Service {
  name: 'TMDB' | 'TVDB' | 'Cinemeta';
  search(kind: NameQuery['kind'], name: string): Promise<Found[]>;
  /** The title asked for, by its IMDb ID; TMDB finds a film by its own number too. Any other id places it nowhere, and
   *  asks nothing. */
  asked(kind: NameQuery['kind'], imdbId: string): Promise<AskedThere>;
}
const isImdbId = (id: string): boolean => /^tt\d+$/.test(id);

/** How long one request may take: the services answered in 0.1 to 0.5 s in the trial, the slowest in 1.3 s. */
const REQUEST_TIMEOUT_MS = 5000;
const strings = (xs: unknown[]): string[] => xs.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
const yearOf = (date: unknown): number[] => (typeof date === 'string' && /^\d{4}/.test(date) ? [Number(date.slice(0, 4))] : []);

function tmdb(key: string): Service {
  const bearer = key.length > 40 || key.startsWith('eyJ');
  const get = async (path: string, params: Record<string, string> = {}) => (await axios.get(`https://api.themoviedb.org/3/${path}`, {
    params: { ...params, ...(bearer ? {} : { api_key: key }) }, headers: bearer ? { Authorization: `Bearer ${key}` } : {}, timeout: REQUEST_TIMEOUT_MS,
  })).data;
  const seg = (kind: NameQuery['kind']) => (kind === 'movie' ? 'movie' : 'tv');
  return {
    name: 'TMDB',
    async search(kind, name) {
      const data = await get(`search/${seg(kind)}`, { query: name, include_adult: 'false' });
      return (data?.results ?? []).map((r: any): Found => ({
        id: `${seg(kind)}/${r.id}`, names: strings([r.title ?? r.name, r.original_title ?? r.original_name]), also: [],
        years: yearOf(r.release_date ?? r.first_air_date),
      }));
    },
    async asked(kind, imdbId) {
      const number = kind === 'movie' ? tmdbNumberOf(imdbId) : undefined;
      if (number === undefined && !isImdbId(imdbId)) return { names: [] };
      const found = number === undefined ? await get(`find/${encodeURIComponent(imdbId)}`, { external_source: 'imdb_id' }) : undefined;
      const hit = number === undefined ? (kind === 'movie' ? found?.movie_results : found?.tv_results)?.[0] : { id: number };
      if (!hit) return { names: [] };
      const d = await get(`${seg(kind)}/${encodeURIComponent(hit.id)}`, { append_to_response: 'alternative_titles,translations' })
        .catch(() => ({ title: hit.title, name: hit.name })); // its record of names failed: the title's ID and name
      const alt = d?.alternative_titles?.titles ?? d?.alternative_titles?.results ?? [];
      const tr = d?.translations?.translations ?? [];
      return {
        id: `${seg(kind)}/${hit.id}`,
        names: strings([d?.title ?? d?.name, d?.original_title ?? d?.original_name, ...alt.map((a: any) => a?.title),
          ...tr.map((t: any) => t?.data?.title ?? t?.data?.name)]),
      };
    },
  };
}

function tvdb(token: () => Promise<string | null>): Service {
  const get = async (path: string, params: Record<string, string> = {}) => {
    const t = await token();
    if (!t) throw new Error('no TVDB token');
    return (await axios.get(`https://api4.thetvdb.com/v4/${path}`, { params, headers: { Authorization: `Bearer ${t}` }, timeout: REQUEST_TIMEOUT_MS })).data;
  };
  const type = (kind: NameQuery['kind']) => (kind === 'movie' ? 'movie' : 'series');
  return {
    name: 'TVDB',
    async search(kind, name) {
      const data = await get('search', { query: name, type: type(kind) });
      return (data?.data ?? []).map((r: any): Found => {
        const tr: Record<string, unknown> = r.translations ?? {};
        return {
          id: `${type(kind)}/${r.tvdb_id}`, names: strings([tr.eng, r.name]), also: strings([...(r.aliases ?? []), ...Object.values(tr)]),
          imdb: strings((r.remote_ids ?? []).map((x: any) => x?.id)).filter(x => x.startsWith('tt')), years: yearOf(r.year),
        };
      });
    },
    async asked(kind, imdbId) {
      if (!isImdbId(imdbId)) return { names: [] };
      const found = await get(`search/remoteid/${encodeURIComponent(imdbId)}`);
      const hit = (found?.data ?? []).map((x: any) => x?.[type(kind)]).find((x: any) => x?.id);
      if (!hit) return { names: [] };
      const d = (await get(`${kind === 'movie' ? 'movies' : 'series'}/${encodeURIComponent(hit.id)}/extended`, { meta: 'translations', short: 'true' })
        .catch(() => ({ data: { name: hit.name } })))?.data ?? {}; // its record of names failed: the title's ID and name
      return {
        id: `${type(kind)}/${hit.id}`,
        names: strings([d.name, ...(d.aliases ?? []).map((a: any) => a?.name ?? a), ...(d.translations?.nameTranslations ?? []).map((t: any) => t?.name)]),
      };
    },
  };
}

function cinemeta(): Service {
  const type = (kind: NameQuery['kind']) => (kind === 'movie' ? 'movie' : 'series');
  const get = async (path: string) => (await axios.get(`https://v3-cinemeta.strem.io/${path}`, { timeout: REQUEST_TIMEOUT_MS })).data;
  return {
    name: 'Cinemeta',
    async search(kind, name) {
      const data = await get(`catalog/${type(kind)}/top/search=${encodeURIComponent(name)}.json`);
      return (data?.metas ?? []).map((m: any): Found => ({
        id: m.imdb_id ?? m.id, imdb: strings([m.imdb_id ?? m.id]), names: strings([m.name]), also: [], years: yearOf(m.releaseInfo),
      }));
    },
    async asked(kind, imdbId) {
      if (!isImdbId(imdbId)) return { names: [] };
      const data = await get(`meta/${type(kind)}/${encodeURIComponent(imdbId)}.json`);
      return { id: imdbId, names: strings([data?.meta?.name]) };
    },
  };
}

// --------------------------------------------------------------------------- the rule

/** A name as the lookup compares it: lower-case letters and digits, accents and umlauts folded, `&` as `and`, a
 *  "(2004)" at its end left out (TVDB names a remake so). Letters of another script stay, less their accents and
 *  sound marks (`バス` and `パス` are the same here, and `ー` goes): without them `제로 A.D.: 새로운 시대`, a name of Zero A.D.,
 *  would be `ad`, the name of any release called `A.D.`. */
export function comparable(name: string): string {
  let s = name.replace(/\s*\(\d{4}\)\s*$/, '').toLowerCase();
  for (const [a, b] of [['ä', 'ae'], ['ö', 'oe'], ['ü', 'ue'], ['ß', 'ss'], ['&', 'and']]) s = s.split(a).join(b);
  return s.normalize('NFKD').replace(/(?![a-z0-9])[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]|[^\p{L}\p{M}\p{N}]/gu, '');
}

/** The Latin letters and digits left of a comparable name once another script's go. */
const latinPart = (name: string): string => name.replace(/[^a-z0-9]/g, '');

/** One service's answer: `asked` when it gives the name for the title asked for (its own names of it, or those its
 *  search answer gives the title); else `another` when the name is exactly another title's main or original name (a
 *  film's year at most one off the release's), and only when the service placed the title asked for; else `unsure`.
 *  A name that fits one of the asked title's only by the Latin letters left of both (`II` and `겨울왕국 II`) proves
 *  neither: `unsure`. */
function judge(query: NameQuery, service: Service['name'], found: Found[], there: AskedThere): NameAnswer {
  const name = comparable(query.name);
  const isAsked = (f: Found) => (there.id !== undefined && f.id === there.id) || !!f.imdb?.includes(query.asked.imdbId);
  const askedNames = [...there.names, ...found.filter(isAsked).flatMap(f => [...f.names, ...f.also])].map(comparable);
  if (askedNames.includes(name)) return { verdict: 'asked', name: query.name, service };
  if (askedNames.some(n => latinPart(n) === latinPart(name))) return { verdict: 'unsure', leftovers: true };
  // A service that did not place the title asked for (no ID of it there, no hit with its IMDb id) cannot tell it from
  // another title: its search may have found the title itself, under a name the title lookup does not know.
  if (there.id === undefined && !found.some(isAsked)) return { verdict: 'unsure' };
  const other = found.find(f => !isAsked(f) && f.names.some(n => comparable(n) === name)
    && (query.kind === 'series' || (query.year !== undefined && f.years.some(y => Math.abs(y - query.year!) <= 1))));
  if (!other) return { verdict: 'unsure' };
  const otherName = other.names.find(n => comparable(n) === name)!;
  return { verdict: 'another', other: query.kind === 'movie' && other.years[0] ? `${otherName} (${other.years[0]})` : otherName, service };
}

/** The services' answers together: `asked` when one gives the name for the title asked for, else `another` when one
 *  says it is another title's (naming every service that did) and none found its Latin letters in a name of the title
 *  asked for (`leftovers`), else `unsure`. A service with no answer says nothing. */
function together(answers: NameAnswer[]): NameAnswer {
  const askedBy = answers.find(a => a.verdict === 'asked');
  if (askedBy) return askedBy;
  const another = answers.filter((a): a is Extract<NameAnswer, { verdict: 'another' }> => a.verdict === 'another');
  if (another.length === 0 || answers.some(a => a.verdict === 'unsure' && a.leftovers)) return { verdict: 'unsure' };
  return { ...another[0], service: another.map(a => a.service).join(' and ') };
}

/** How long an answer is remembered: a day, as the title lookup's IDs. */
const REMEMBER_S = 86400;

/** The name lookup every list and hunt asks (one, so its answers are remembered across a title's lists and plays). */
export const sharedNameLookup: NameLookup = { lookUp: query => theLookup().lookUp(query) };
let services: NameLookup | undefined;
const theLookup = (): NameLookup => (services ??= serviceNameLookup());

/** The lookup's waits and clock: the numbers above by default; a test may shorten them or move the clock. */
export interface LookupTiming { waitMs?: number; capMs?: number; downMs?: number; now?: () => number }

/**
 * The real name lookup: TMDB and TVDB together, each when its key is set (`config.searchConfig`, read at each lookup);
 * Cinemeta, which needs no key, only when neither is. Each answer is remembered (a day), so a title's next list asks
 * nothing again; one that comes after the lookup stopped waiting is kept for then too. A failed request is not
 * remembered. The rules:
 * - The first service that gives the name for the title asked for settles it at once.
 * - When the first answer is "another", the other is waited for SERVICE_WAIT_MS; when it is "can't tell", up to the
 *   title's TITLE_LOOKUP_CAP_MS.
 * - With two services a name is another title's only when both answered and neither gave it, or a name with the same
 *   Latin letters, for the title asked for; else it stays unsure. With one service (one key, or Cinemeta) its answer stands.
 * - A service whose request fails is down for SERVICE_DOWN_MS at once; one that gives no answer in its wait
 *   SLOW_STRIKES times in a row, too. While down it is neither asked nor waited for.
 */
export function serviceNameLookup(timing: LookupTiming = {}): NameLookup {
  const { waitMs = SERVICE_WAIT_MS, capMs = TITLE_LOOKUP_CAP_MS, downMs = SERVICE_DOWN_MS, now = Date.now } = timing;
  const remembered = new NodeCache({ stdTTL: REMEMBER_S, useClones: false });
  const once = <T>(key: string, ask: () => Promise<T>): Promise<T> => {
    const hit = remembered.get<Promise<T>>(key);
    if (hit) return hit;
    const p = ask();
    remembered.set(key, p);
    p.catch(() => remembered.del(key));
    return p;
  };
  const services = (): Service[] => {
    const keys = config.searchConfig;
    const list = [...(keys?.tmdbApiKey ? [tmdb(keys.tmdbApiKey)] : []), ...(keys?.tvdbApiKey ? [tvdb(getTvdbToken)] : [])];
    return list.length > 0 ? list : [cinemeta()];
  };
  // Each service's health: down until when, and its slow answers in a row
  const health = new Map<Service['name'], { downUntil: number; slow: number }>();
  const of = (name: Service['name']) => { let h = health.get(name); if (!h) health.set(name, h = { downUntil: 0, slow: 0 }); return h; };
  const isDown = (name: Service['name']) => of(name).downUntil > now();
  const down = (name: Service['name'], why: string) => {
    Object.assign(of(name), { downUntil: now() + downMs, slow: 0 });
    console.warn(`⚠️  Name lookup: ${name} left out for ${Math.round(downMs / 1000)} s (${why})`);
  };
  const slow = (name: Service['name']) => { if (++of(name).slow >= SLOW_STRIKES) down(name, `no answer in its wait ${SLOW_STRIKES} times in a row`); };
  /** One service's answer, or null when its request failed (it is down then, unless only its time ran out). */
  const answerOf = (s: Service, query: NameQuery): Promise<NameAnswer | null> => Promise.all([
    once(`${s.name}|search|${query.kind}|${query.name.toLowerCase()}`, () => s.search(query.kind, query.name)),
    once(`${s.name}|asked|${query.kind}|${query.asked.imdbId}`, () => s.asked(query.kind, query.asked.imdbId)),
  ]).then(([found, there]) => {
    return judge(query, s.name, found, { ...there, names: [...there.names, ...query.asked.names] });
  }, (err: Error & { code?: string }) => {
    // A request whose own time ran out is slow, counted where the lookup waited for it; any other failure: down at once
    if (err.code !== 'ECONNABORTED' && err.code !== 'ETIMEDOUT') down(s.name, `no answer for "${query.name}": ${err.message}`);
    return null;
  });
  const unsure: NameAnswer = { verdict: 'unsure' };
  return {
    async lookUp(query) {
      const all = services();
      const up = all.filter(s => !isDown(s.name));
      if (up.length === 0) return unsure;
      const started = now();
      const pending = new Map(up.map(s => [s.name, answerOf(s, query).then(a => ({ name: s.name, a }))]));
      /** The next service to answer within `ms`, or undefined: then every service still pending was waited for and is slow. */
      const next = async (ms: number) => {
        const r = await within(Promise.race(pending.values()), Math.max(0, ms), undefined);
        // An answer in its wait ends a service's slow streak (a late one, which only the remembered answers keep, does not)
        if (r) { pending.delete(r.name); if (r.a) of(r.name).slow = 0; } else for (const name of pending.keys()) slow(name);
        return r;
      };
      const left = () => capMs - (now() - started);
      if (all.length === 1) return (await next(waitMs))?.a ?? unsure; // one service: its answer stands
      const first = await next(left());
      if (!first) return unsure;
      // The other service is down or failed: only "given for the asked title" settles it; nothing is dropped
      if (up.length < all.length || first.a === null) {
        const alone = first.a ?? (await next(left()))?.a;
        return alone?.verdict === 'asked' ? alone : unsure;
      }
      if (first.a.verdict === 'asked') return first.a;
      const second = await next(first.a.verdict === 'another' ? waitMs : left());
      if (!second?.a) return unsure; // the other gave no answer: not both answered
      if (second.a.verdict === 'asked') return second.a;
      return first.a.verdict === 'another' || second.a.verdict === 'another' ? together([first.a, second.a]) : unsure;
    },
  };
}

// --------------------------------------------------------------------------- an odd name, for the list and the hunt

/** `promise`'s answer, or `fallback` when none comes within `ms`; the timer is cleared either way. */
export async function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The name lookup's answer for an odd name's release under a title (its IMDb id, or what stands for it): the name its release gives
 * (`oddNameQuery`), asked with the names the title lookup knows the title by. Unsure when the name can't be looked
 * up, the lookup fails, the name is the title's but the release says another year, season or episode (a remake filed
 * under the title's ID), or (with `capMs`) no answer comes in time; a later answer is still remembered by the lookup.
 * The one way the list (listRule.ts) and the hunt (playEntry.ts, streamHandler.ts) ask it.
 */
export async function lookUpOdd(release: string, flow: FlowTitle, imdbId: string,
  { capMs, names = sharedNameLookup }: { capMs?: number; names?: NameLookup } = {}): Promise<NameAnswer> {
  const unsure: NameAnswer = { verdict: 'unsure' };
  const query = oddNameQuery(release, flow);
  if (!query || !flow.name) return unsure;
  const asked = { imdbId, names: [flow.name, ...(flow.otherNames ?? []), ...(flow.knownNames ?? [])] };
  const answer = names.lookUp({ ...query, asked })
    .then(said => (said.verdict === 'asked' && oddNameSaysAnother(release, flow) ? unsure : said), () => unsure);
  return capMs === undefined ? answer : within(answer, capMs, unsure);
}
