// The Status page's server calls (src/routes/status.ts), through the app's one API call (lib/api, which keeps the login).
import { api } from '@/lib/api';

export type Tone = 'ok' | 'warn' | 'danger' | 'off';

export interface Verdict {
  level: 'ok' | 'warn' | 'danger';
  text: string;
  reason?: string;
  action?: { label: string; to: string } | { label: string; check: true };
}

export interface Connection {
  tone: Tone;
  state: string;
  detail?: string;
  label?: string;
}

export interface PlayRecord {
  at: string;
  title: string;
  result: 'played' | 'failed';
  seconds?: number;
  release?: string;
  indexer?: string;
  failedSources: number;
  reason?: string;
  /** Setup's Poke the Beast's showing, not a Player's. */
  by?: ShowingBy;
  /** The name of the Device profile whose link it came through; null for one deleted since. */
  profile?: string | null;
}

/** Whose showing it is when not a Player's: the server's `ShowingBy` (src/utils/stepTiming.ts), setup's Poke the Beast. */
export type ShowingBy = 'try-it';

export interface StatusData {
  verdict: Verdict;
  connections: {
    checkedAt: string;
    reactor: Connection;
    provider: Connection;
    indexers: Connection & { list: { name: string; tone: 'ok' | 'warn' | 'danger'; message: string }[]; off: number };
    lookups: Connection & { tmdb: Tone; tvdb: Tone };
  };
  plays: PlayRecord[];
  today: { plays: number; failed: number; medianSeconds: number | null };
  version: string;
}

/** What is in each cache (src/status/caches.ts); no `video` when the Backend keeps none. */
export interface CachesHeld {
  video?: { bytes: number | null };
  search: { titles: number; searches: number };
  nzb: { files: number; bytes: number };
  sources: { healthy: number; dead: number };
}
export type CacheName = keyof CachesHeld;

/** Why a call failed, in words; `signedOut` when the server wants a sign-in. */
export class CallError extends Error {
  constructor(message: string, readonly signedOut = false) {
    super(message);
  }
}

async function call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await api<T & { error?: string; message?: string }>(path, { method, ...(body === undefined ? {} : { body }) });
  if (r.status === 401) throw new CallError('Your sign-in has ended', true);
  if (r.status === 0) throw new CallError(r.body.message ?? "Codename: Kaiju didn't answer. Check it is running, then try again.");
  if (r.status < 200 || r.status >= 300) throw new CallError(r.body.error ? `Codename: Kaiju said: ${r.body.error}` : `Codename: Kaiju answered ${r.status}`);
  return r.body;
}

export const getStatus = (fresh = false) => call<StatusData>(`/api/status${fresh ? '?fresh=1' : ''}`);

export const getCaches = () => call<CachesHeld>('/api/status/caches');

/** Clears one cache, or all without a name; `caches` is what is in each after it. */
export const clearCache = (cache?: CacheName) =>
  call<{ message: string; caches: CachesHeld }>('/api/status/clear-cache', 'POST', cache ? { cache } : {});

export const clearHistory = () => call<{ message: string }>('/api/status/clear-history', 'POST');

type ConfigBody = { detailedLog?: boolean; error?: string; message?: string };

/** Whether the log names titles, release names and usernames (Codename: Kaiju's settings, /api/config). */
export const getDetailedLog = async () => (await call<ConfigBody>('/api/config')).detailedLog === true;

/** Switch Field Notes; resolves with what Codename: Kaiju now holds. */
export async function saveDetailedLog(on: boolean): Promise<boolean> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { detailedLog: on } });
  if (r.status === 200) return r.body.detailedLog === true;
  throw new Error(r.status === 401 ? 'you are signed out. Sign in again, then switch it.' : (r.body.message ?? r.body.error ?? `Codename: Kaiju answered ${r.status}.`));
}
