/**
 * The Indexers page's table: each indexer with its state in words, its use of today's
 * limits as the indexer reports it, what Kaiju Search asks it by, and whether it is on. Failing indexers come first,
 * then the others in the config's order.
 *
 * Each switched-on indexer is checked the way the Status page checks it (`checkIndexer`: its caps, and a failed search
 * since); a check is kept for CHECK_TTL_MS per address and key, so the page and the sidebar's failing count can be read
 * again and again without asking the indexers. One that rests or refused its key is not asked (cooldown.ts). A change to an indexer (switched on, a new key) checks it again.
 *
 * Removing keeps the indexer for UNDO_MS under a token, so "Removed. Undo" puts it back where it was, as it was,
 * with its Cooldown, its refused key and the day's counts. That is in memory only: without Undo they are forgotten.
 */
import { randomUUID } from 'crypto';
import type { RateLimits, UsenetIndexer } from '../types.js';
import { config, getIndexers, addIndexer, deleteIndexer, reorderIndexers, updateIndexer } from '../config/index.js';
import { CHECK_TTL_MS, checkIndexer, checkLookups, heldBackState, indexerCountsSummary, noteIndexerChanged, type IndexerState, type Tone } from '../status/connections.js';
import { idWaysOf, type SearchWay } from '../addon/kaijuSearch.js';
import { shownAddress } from '../config/savedSecrets.js';
import { backupPlace } from './backupLevel.js';
import { cooldown, type RestKind, type Standing } from './cooldown.js';
import { RATE_LIMITS, RATE_LIMIT_NAMES, checkRateLimits, rateLimitsOf } from './rateLimits.js';
import { entriesOf, putBackEntries, type IndexerEntries } from './state.js';
import { forgetUsage, usageOf } from './usage.js';
import type { ApiLimits } from '../parsers/newznabClient.js';

export interface IndexerRow {
  name: string;
  /** The API address, without a login or key that is in it (`shownAddress`); the key is never sent. */
  url: string;
  /** The API address's host. */
  host: string;
  enabled: boolean;
  /** "Asked by IMDb, TVDB, and by name". */
  askedBy: string;
  /** Its place among the backups (`backupPlace`): 0 is Main; Backup 1 and up are asked only when those before found no sure Source. */
  backupPlace: number;
  /** Its Rate limits; one that is absent is not set. */
  rateLimits: RateLimits;
  /** ok: answering; warn: resting; danger: failing (message says why); off: switched off. */
  state: {
    tone: 'ok' | 'warn' | 'danger' | 'off'; message: string; checkedAt?: string;
    keyRefused?: true;
    /** What rests (absent: both kinds) and until when; no `until`: the next request of that kind shows whether it is open.
     *  `own`: by the user's own daily limit. */
    resting?: { only?: RestKind; until?: string; own?: true };
  };
  /** When its daily limit was last seen to be open again. */
  lastReset?: string;
  /** What the indexer reported of today's use; absent when it doesn't report. */
  usage?: ApiLimits;
}

export interface IndexerTable {
  indexers: IndexerRow[];
  failing: number;
  summary: string;
  /** The title lookups' keys: ok works, danger doesn't, off not set. */
  lookups: { tmdb: Tone; tvdb: Tone };
}

const WAY_NAMES: Record<Exclude<SearchWay, 'text'>, string> = { imdb: 'IMDb', tmdb: 'TMDB', tvdb: 'TVDB' };

/** What Kaiju Search asks the indexer by, for films and shows together (`idWaysOf`), then by name. */
export function askedBy(ix: Pick<UsenetIndexer, 'caps'>): string {
  const ways = new Set([...idWaysOf('movie', ix.caps), ...idWaysOf('tv', ix.caps)]);
  const ids = (Object.keys(WAY_NAMES) as (keyof typeof WAY_NAMES)[]).filter((w) => ways.has(w)).map((w) => WAY_NAMES[w]);
  return ids.length ? `Asked by ${ids.join(', ')}, and by name` : 'Asked by name only';
}

const host = (url: string) => {
  try { return new URL(url).host; } catch { return shownAddress(url); }
};

const checks = new Map<string, { at: number; state: Promise<IndexerState> }>();
const checkKey = (ix: UsenetIndexer) => `${ix.name}\u0000${ix.url}\u0000${ix.apiKey}`;

function stateOf(ix: UsenetIndexer, fresh: boolean): Promise<IndexerState> {
  const key = checkKey(ix);
  const kept = checks.get(key);
  if (!fresh && kept && Date.now() - kept.at < CHECK_TTL_MS) return kept.state;
  const state = checkIndexer(ix);
  checks.set(key, { at: Date.now(), state });
  return state;
}

/** The state as the Cooldown has it now, whatever a kept check says; else the check. */
async function liveStateOf(ix: UsenetIndexer, fresh: boolean): Promise<IndexerState> {
  const heldBack = heldBackState(ix.name);
  if (heldBack) return heldBack;
  const kept = await stateOf(ix, fresh);
  return heldBackState(ix.name) ?? (kept.is === 'open' ? kept : stateOf(ix, true));
}

const isoOf = (ms: number) => new Date(ms).toISOString();
function restingOf(s: Standing): Pick<IndexerRow['state'], 'keyRefused' | 'resting'> {
  if (s.is === 'open') return {};
  if (s.is === 'key refused') return { keyRefused: true };
  return { resting: { ...(s.only ? { only: s.only } : {}), ...(s.until ? { until: isoOf(s.until) } : {}), ...(s.own ? { own: true } : {}) } };
}

/** The indexer changed: check it again on the next read, here and on Status. */
function changed(name: string): void {
  for (const k of checks.keys()) if (k.startsWith(name + '\u0000')) checks.delete(k);
  noteIndexerChanged();
}

let lookups: { at: number; key: string; value: Promise<IndexerTable['lookups']> } | null = null;

/** The title lookups' state, checked again when a key changed, on `fresh`, or after CHECK_TTL_MS. */
function lookupsState(fresh: boolean): Promise<IndexerTable['lookups']> {
  const { tmdbApiKey, tvdbApiKey, tvdbPin } = config.searchConfig ?? {};
  const key = [tmdbApiKey, tvdbApiKey, tvdbPin].join('\u0000');
  if (fresh || !lookups || lookups.key !== key || Date.now() - lookups.at >= CHECK_TTL_MS) {
    lookups = { at: Date.now(), key, value: checkLookups().then((l) => ({ tmdb: l.tmdb, tvdb: l.tvdb })) };
  }
  return lookups.value;
}

export async function getIndexerTable({ fresh = false, withLookups = true } = {}): Promise<IndexerTable> {
  const all = getIndexers();
  const looked = withLookups ? lookupsState(fresh) : Promise.resolve({ tmdb: 'off' as Tone, tvdb: 'off' as Tone });
  const rows = await Promise.all(all.map(async (ix): Promise<IndexerRow> => {
    const base = { name: ix.name, url: shownAddress(ix.url), host: host(ix.url), enabled: ix.enabled !== false, askedBy: askedBy(ix), backupPlace: backupPlace(ix), rateLimits: rateLimitsOf(ix.rateLimits) };
    if (ix.enabled === false) return { ...base, state: { tone: 'off', message: 'Off' } };
    const s = await liveStateOf(ix, fresh);
    const standing = cooldown.standing(ix.name);
    return {
      ...base, state: { tone: s.tone, message: s.message, checkedAt: s.checkedAt, ...restingOf(standing) }, usage: usageOf(ix.name),
      ...(standing.lastReset ? { lastReset: isoOf(standing.lastReset) } : {}),
    };
  }));
  const failing = rows.filter((r) => r.state.tone === 'danger');
  const on = rows.filter((r) => r.enabled);
  const resting = on.filter((r) => r.state.tone === 'warn').length;
  const summary = rows.length === 0
    ? 'None yet. Add your first one from the list.'
    : indexerCountsSummary({ answering: on.length - failing.length - resting, resting, failing: failing.length, off: rows.length - on.length });
  return {
    indexers: [...failing, ...rows.filter((r) => r.state.tone !== 'danger')],
    failing: failing.length,
    summary,
    lookups: await looked,
  };
}

// --------------------------------------------------------------------------- Changes

export type Reply = { ok: true; message: string } | { ok: false; status: number; message: string };

const find = (name: string) => getIndexers().find((i) => i.name === name);
const notFound = (name: string): Reply => ({ ok: false, status: 404, message: `There is no indexer called ${name}. Reload the page to see your indexers.` });

/** Switch an indexer on or off; it is saved at once. */
export function switchIndexer(name: string, on: boolean): Reply {
  if (!find(name)) return notFound(name);
  updateIndexer(name, { enabled: on });
  changed(name);
  return { ok: true, message: 'Saved' };
}

/** Give an indexer its place among the backups, 0 for Main; it is saved at once, in the form `backupPlace` reads. */
export function saveBackupPlace(name: string, place: unknown): Reply {
  if (!find(name)) return notFound(name);
  if (!Number.isSafeInteger(place) || (place as number) < 0) return { ok: false, status: 400, message: 'Choose Main or one of the Backup numbers.' };
  updateIndexer(name, { backup: place !== 0, backupLevel: (place as number) >= 2 ? place as number : undefined });
  return { ok: true, message: 'Saved' };
}

/** Save an indexer's Rate limits, all together: one left out is not set any more. The indexer is not asked. */
export function saveRateLimits(name: string, given: unknown): Reply {
  if (!find(name)) return notFound(name);
  if (!given || typeof given !== 'object' || Array.isArray(given)) return { ok: false, status: 400, message: 'Send the rate limits to save.' };
  const { limits, wrong } = checkRateLimits(given as Record<string, unknown>);
  const first = RATE_LIMITS.find((k) => wrong[k]);
  if (first) return { ok: false, status: 400, message: `${RATE_LIMIT_NAMES[first]}: ${wrong[first]}` };
  updateIndexer(name, { rateLimits: Object.keys(limits).length ? limits : undefined });
  return { ok: true, message: 'Saved' };
}

const UNDO_MS = 10 * 60 * 1000;
const removed = new Map<string, { at: number; indexer: UsenetIndexer; index: number; known: IndexerEntries }>();

/** Remove an indexer, keeping it under a token for Undo. */
export function removeIndexer(name: string): Reply & { undo?: string } {
  const all = getIndexers();
  const index = all.findIndex((i) => i.name === name);
  if (index === -1) return notFound(name);
  const token = randomUUID();
  for (const [k, r] of removed) if (Date.now() - r.at > UNDO_MS) removed.delete(k);
  removed.set(token, { at: Date.now(), indexer: { ...all[index] }, index, known: entriesOf(name) });
  deleteIndexer(name);
  forgetUsage(name);
  changed(name);
  return { ok: true, message: `Removed ${name}.`, undo: token };
}

/** Undo a removal: the indexer goes back where it was, as it was. */
export function restoreIndexer(token: string): Reply {
  const r = removed.get(token);
  if (!r || Date.now() - r.at > UNDO_MS) return { ok: false, status: 410, message: 'This removal can no longer be undone. Add the indexer again.' };
  const { indexer, index, known } = r;
  if (find(indexer.name)) return { ok: false, status: 409, message: `You already have an indexer called ${indexer.name}.` };
  const { enabled, ...rest } = indexer;
  addIndexer(rest);
  putBackEntries(indexer.name, known);
  updateIndexer(indexer.name, { enabled }); // the day's counts follow its limits here (dayCounts.ts)
  const list = getIndexers();
  const back = list.pop()!;
  list.splice(Math.min(index, list.length), 0, back);
  reorderIndexers(list);
  removed.delete(token);
  changed(indexer.name);
  return { ok: true, message: `${indexer.name} is back.` };
}

/** Change an indexer's address or key after a passing test search (the caller runs it); the key is never sent back.
 *  The indexer may have been removed while its test search ran. */
export function saveTestedIndexer(name: string, updates: Pick<UsenetIndexer, 'url' | 'apiKey' | 'local'> & { caps?: UsenetIndexer['caps'] }): Reply {
  if (!find(name)) return notFound(name);
  updateIndexer(name, { url: updates.url, apiKey: updates.apiKey, local: updates.local, ...(updates.caps ? { caps: updates.caps } : {}) });
  cooldown.passedTest(name);
  changed(name);
  return { ok: true, message: 'Saved' };
}

/** What a passing Try now or Retry means, in words: the door told the Cooldown of its answer. The test search is the
 *  indexer's check too, so the table read next asks nothing more. */
export function triedIndexer(ix: UsenetIndexer): string {
  changed(ix.name);
  checks.set(checkKey(ix), { at: Date.now(), state: Promise.resolve({ name: ix.name, tone: 'ok', is: 'open', message: 'Answering', checkedAt: isoOf(Date.now()) }) });
  const s = cooldown.standing(ix.name);
  return s.is === 'resting' && s.only === 'grab'
    ? `The test search worked. The next download shows whether ${ix.name} gives downloads again.` : `The test search worked: ${ix.name} is asked again.`;
}
