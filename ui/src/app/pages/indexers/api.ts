// The Indexers page's server calls (src/routes/indexerTable.ts), through the app's one API call (lib/api).
import { api } from '@/lib/api';
import type { RateLimits } from '../../../../../src/indexers/rateLimits.ts';

export type { RateLimits };

export type Tone = 'ok' | 'warn' | 'danger' | 'off';

export interface Usage {
  searches?: number;
  searchesMax?: number;
  downloads?: number;
  downloadsMax?: number;
}

export interface IndexerRow {
  name: string;
  url: string;
  host: string;
  enabled: boolean;
  askedBy: string;
  /** 0: Main. 1 and up: Backup 1, Backup 2 and so on, asked only when those before it found nothing sure. */
  backupPlace: number;
  /** Its Rate limits; one that is absent is not set. */
  rateLimits: RateLimits;
  /** warn: it rests, `resting` saying what (absent: everything) and until when (absent: the next request shows it). */
  state: {
    tone: 'ok' | 'warn' | 'danger' | 'off';
    message: string;
    checkedAt?: string;
    keyRefused?: true;
    resting?: { only?: 'search' | 'grab'; until?: string; own?: true };
  };
  usage?: Usage;
  /** When its daily limit was last seen to be open again. */
  lastReset?: string;
}

export interface IndexerTable {
  indexers: IndexerRow[];
  failing: number;
  summary: string;
  lookups: { tmdb: Tone; tvdb: Tone };
}

export interface Said {
  ok: boolean;
  message: string;
}

const words = (status: number, body: { message?: string; error?: string } | null) =>
  body?.message ?? body?.error ?? `Codename: Kaiju answered ${status}.`;

export async function loadTable(fresh = false): Promise<IndexerTable | { error: string; signedOut: boolean }> {
  const r = await api<IndexerTable & { message?: string }>(`/api/indexers/table${fresh ? '?fresh=1' : ''}`);
  if (r.status !== 200 || !Array.isArray(r.body?.indexers)) return { error: words(r.status, r.body), signedOut: r.status === 401 };
  return r.body;
}

async function post<T extends object = object>(path: string, body: unknown = {}): Promise<Said & T> {
  const r = await api<Partial<Said> & T & { error?: string }>(path, { method: 'POST', body });
  return { ...r.body, ok: r.status === 200 && r.body?.ok === true, message: words(r.status, r.body) } as Said & T;
}

const at = (name: string) => `/api/indexers/${encodeURIComponent(name)}`;

export const switchIndexer = (name: string, on: boolean) => post(`${at(name)}/switch`, { on });
/** Try now and Retry: one small test search. */
export const tryIndexer = (name: string) => post(`${at(name)}/try`);
export const saveBackupPlace = (name: string, place: number) => post(`${at(name)}/backup`, { place });
export const saveRateLimits = (name: string, rateLimits: RateLimits) => post(`${at(name)}/limits`, { rateLimits });
export const removeIndexer = (name: string) => post<{ undo?: string }>(`${at(name)}/remove`);
export const restoreIndexer = (undo: string) => post('/api/indexers/restore', { undo });
export const updateIndexer = (name: string, body: { url?: string; apiKey?: string }) => post(`${at(name)}/update`, body);

type ConfigBody = { survey?: boolean; error?: string; message?: string };

/** Whether the Survey is on (Codename: Kaiju's settings, /api/config); undefined when that can't be read. */
export async function getSurvey(): Promise<boolean | undefined> {
  const r = await api<ConfigBody>('/api/config');
  return r.status === 200 ? r.body.survey === true : undefined;
}

/** Switch the Survey; resolves with what Codename: Kaiju now holds. */
export async function saveSurvey(on: boolean): Promise<boolean> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { survey: on } });
  if (r.status === 200) return r.body.survey === true;
  throw new Error(r.status === 401 ? 'you are signed out. Sign in again, then switch it.' : words(r.status, r.body));
}
