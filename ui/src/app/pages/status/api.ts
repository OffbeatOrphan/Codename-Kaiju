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
  /** Setup's Try it's showing, not a Player's. */
  by?: ShowingBy;
}

/** Whose showing it is when not a Player's: the server's `ShowingBy` (src/utils/stepTiming.ts), setup's Try it. */
export type ShowingBy = 'try-it';

export interface StatusData {
  verdict: Verdict;
  connections: {
    checkedAt: string;
    altmount: Connection;
    provider: Connection;
    indexers: Connection & { list: { name: string; tone: 'ok' | 'danger'; message: string }[]; off: number };
    lookups: Connection & { tmdb: Tone; tvdb: Tone };
  };
  plays: PlayRecord[];
  today: { plays: number; failed: number; medianSeconds: number | null };
  version: string;
}

/** Why a call failed, in words; `signedOut` when the server wants a sign-in. */
export class CallError extends Error {
  constructor(message: string, readonly signedOut = false) {
    super(message);
  }
}

async function call<T>(path: string, method = 'GET'): Promise<T> {
  const r = await api<T & { error?: string; message?: string }>(path, { method });
  if (r.status === 401) throw new CallError('Your sign-in has ended', true);
  if (r.status === 0) throw new CallError(r.body.message ?? "Codename: Kaiju didn't answer. Check it is running, then try again.");
  if (r.status < 200 || r.status >= 300) throw new CallError(r.body.error ? `Codename: Kaiju said: ${r.body.error}` : `Codename: Kaiju answered ${r.status}`);
  return r.body;
}

export const getStatus = (fresh = false) => call<StatusData>(`/api/status${fresh ? '?fresh=1' : ''}`);

export const clearCache = () => call<{ message: string }>('/api/status/clear-cache', 'POST');
