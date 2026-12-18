// The Indexers page's server calls (src/routes/indexerTable.ts), through the app's one API call (lib/api).
import { api } from '@/lib/api';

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
  viaProxy: boolean;
  askedBy: string;
  /** A backup indexer: asked only when the others found nothing sure. */
  backup: boolean;
  state: { tone: 'ok' | 'danger' | 'off'; message: string; checkedAt?: string };
  usage?: Usage;
}

export interface IndexerTable {
  indexers: IndexerRow[];
  failing: number;
  /** `address` comes without its login; `hasLogin`: one is saved. */
  proxy: { address: string; hasLogin: boolean; fromEnv: boolean };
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
export const markBackup = (name: string, on: boolean) => post(`${at(name)}/backup`, { on });
export const removeIndexer = (name: string) => post<{ undo?: string }>(`${at(name)}/remove`);
export const restoreIndexer = (undo: string) => post('/api/indexers/restore', { undo });
export const updateIndexer = (name: string, body: { url?: string; apiKey?: string }) => post(`${at(name)}/update`, body);
export const saveProxy = (address: string, through: string[]) => post('/api/indexers/proxy', { address, through });
