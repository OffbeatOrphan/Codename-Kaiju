/**
 * The Indexers page's table: each indexer with its state in words, its use of today's
 * limits as the indexer reports it, what Kaiju Search asks it by, whether it is on, and whether it goes through the
 * indexer proxy. Failing indexers come first, then the others in the config's order.
 *
 * Each switched-on indexer is checked the way the Status page checks it (`checkIndexer`: its caps, and a failed search
 * since); a check is kept for CHECK_TTL_MS per address and key, so the page and the sidebar's failing count can be read
 * again and again without asking the indexers. A change to an indexer (switched on, a new key) checks it again.
 *
 * Removing keeps the indexer for UNDO_MS under a token, so "Removed. Undo" puts it back where it was, as it was.
 */
import { randomUUID } from 'crypto';
import type { UsenetIndexer } from '../types.js';
import { config, configData, saveConfigFile, getIndexers, addIndexer, deleteIndexer, reorderIndexers, updateIndexer } from '../config/index.js';
import { CHECK_TTL_MS, checkIndexer, checkLookups, noteIndexerChanged, type IndexerState, type Tone } from '../status/connections.js';
import { idWaysOf, type SearchWay } from '../addon/kaijuSearch.js';
import { hasLogin, shownAddress } from '../config/savedSecrets.js';
import { forgetUsage, usageOf } from './usage.js';
import type { ApiLimits } from '../parsers/newznabClient.js';

export interface IndexerRow {
  name: string;
  /** The API address, without a login or key that is in it (`shownAddress`); the key is never sent. */
  url: string;
  /** The API address's host. */
  host: string;
  enabled: boolean;
  /** Searches to it go through the indexer proxy. */
  viaProxy: boolean;
  /** "Asked by IMDb, TVDB, and by name". */
  askedBy: string;
  /** A backup indexer: asked for a title only when the others found no sure Source. */
  backup: boolean;
  /** ok: answering; danger: failing (message says why); off: switched off. */
  state: { tone: 'ok' | 'danger' | 'off'; message: string; checkedAt?: string };
  /** What the indexer reported of today's use; absent when it doesn't report. */
  usage?: ApiLimits;
}

export interface ProxyView {
  /** The proxy's address without its login; empty when the proxy is off. */
  address: string;
  /** The saved address has a login (username and password) in it. */
  hasLogin: boolean;
  /** Set on this machine by PROXY_URL / PROXY_MODE, so the page can't change it. */
  fromEnv: boolean;
}

export interface IndexerTable {
  indexers: IndexerRow[];
  failing: number;
  proxy: ProxyView;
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

function proxyOn(): boolean {
  return config.proxyMode === 'http' && !!config.proxyUrl;
}

export function proxyView(): ProxyView {
  const address = proxyOn() ? config.proxyUrl ?? '' : '';
  return { address: shownAddress(address), hasLogin: hasLogin(address), fromEnv: !!(process.env.PROXY_URL || process.env.PROXY_MODE) };
}

const viaProxy = (name: string) => proxyOn() && config.proxyIndexers?.[name] !== false;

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
    const base = { name: ix.name, url: shownAddress(ix.url), host: host(ix.url), enabled: ix.enabled !== false, viaProxy: viaProxy(ix.name), askedBy: askedBy(ix), backup: ix.backup === true };
    if (ix.enabled === false) return { ...base, state: { tone: 'off', message: 'Off' } };
    const s = await stateOf(ix, fresh);
    return { ...base, state: { tone: s.tone, message: s.message, checkedAt: s.checkedAt }, usage: usageOf(ix.name) };
  }));
  const failing = rows.filter((r) => r.state.tone === 'danger');
  return {
    indexers: [...failing, ...rows.filter((r) => r.state.tone !== 'danger')],
    failing: failing.length,
    proxy: proxyView(),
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

/** Make an indexer a backup or not; it is saved at once. */
export function markBackup(name: string, on: boolean): Reply {
  if (!find(name)) return notFound(name);
  updateIndexer(name, { backup: on });
  return { ok: true, message: 'Saved' };
}

const UNDO_MS = 10 * 60 * 1000;
const removed = new Map<string, { at: number; indexer: UsenetIndexer; index: number; proxy?: boolean }>();

/** Remove an indexer, keeping it under a token for Undo. */
export function removeIndexer(name: string): Reply & { undo?: string } {
  const all = getIndexers();
  const index = all.findIndex((i) => i.name === name);
  if (index === -1) return notFound(name);
  const token = randomUUID();
  for (const [k, r] of removed) if (Date.now() - r.at > UNDO_MS) removed.delete(k);
  removed.set(token, { at: Date.now(), indexer: { ...all[index] }, index, proxy: config.proxyIndexers?.[name] });
  deleteIndexer(name);
  forgetUsage(name);
  changed(name);
  return { ok: true, message: `Removed ${name}.`, undo: token };
}

/** Undo a removal: the indexer goes back where it was, as it was. */
export function restoreIndexer(token: string): Reply {
  const r = removed.get(token);
  if (!r || Date.now() - r.at > UNDO_MS) return { ok: false, status: 410, message: 'This removal can no longer be undone. Add the indexer again.' };
  const { indexer, index } = r;
  if (find(indexer.name)) return { ok: false, status: 409, message: `You already have an indexer called ${indexer.name}.` };
  const { enabled, ...rest } = indexer;
  addIndexer(rest);
  updateIndexer(indexer.name, { enabled });
  const list = getIndexers();
  const back = list.pop()!;
  list.splice(Math.min(index, list.length), 0, back);
  reorderIndexers(list);
  if (r.proxy !== undefined) {
    configData.proxyIndexers = { ...(configData.proxyIndexers ?? {}), [indexer.name]: r.proxy };
    saveConfigFile(configData);
  }
  removed.delete(token);
  changed(indexer.name);
  return { ok: true, message: `${indexer.name} is back.` };
}

/** Change an indexer's address or key after a passing test search (the caller runs it); the key is never sent back.
 *  The indexer may have been removed while its test search ran. */
export function saveTestedIndexer(name: string, updates: Pick<UsenetIndexer, 'url' | 'apiKey'> & { caps?: UsenetIndexer['caps'] }): Reply {
  if (!find(name)) return notFound(name);
  updateIndexer(name, { url: updates.url, apiKey: updates.apiKey, ...(updates.caps ? { caps: updates.caps } : {}) });
  changed(name);
  return { ok: true, message: 'Saved' };
}
