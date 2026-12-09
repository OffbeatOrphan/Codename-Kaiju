// The title lookups' keys: which are saved, and each key's Save and test. The server never sends a key back.
import { api } from '@/lib/api';
import type { Step } from '@/components/Steps';

export interface LookupsView {
  tmdb: { saved: boolean };
  tvdb: { saved: boolean; hasPin: boolean };
}

export interface KeyReply {
  ok: boolean;
  message: string;
}

export async function loadLookups(): Promise<LookupsView | { error: string }> {
  const r = await api<Partial<LookupsView> & { message?: string; error?: string }>('/api/lookups');
  if (r.status !== 200 || !r.body.tmdb || !r.body.tvdb) return { error: r.body?.message ?? r.body?.error ?? `Codename: Kaiju answered ${r.status}.` };
  return { tmdb: r.body.tmdb, tvdb: r.body.tvdb };
}

/** Save and test: the key is saved only when TMDB or TVDB takes it. */
export async function saveKey(which: 'tmdb' | 'tvdb', body: { key: string; pin?: string }): Promise<KeyReply> {
  const r = await api<Partial<KeyReply> & { error?: string }>(`/api/lookups/${which}`, { method: 'POST', body });
  return {
    ok: r.status === 200 && r.body?.ok === true,
    message: r.body?.message ?? r.body?.error ?? `Codename: Kaiju answered ${r.status}.`,
  };
}

// Facts: TMDB's and TVDB's own pages, 2026-11-30.
export const tmdbSteps: Step[] = [
  { text: 'Make a free TMDB account', link: 'https://www.themoviedb.org/signup' },
  { text: 'Open Settings, then API, in the left sidebar', link: 'https://www.themoviedb.org/settings/api' },
  { text: 'Agree to the terms and fill in the short form (personal use)' },
  { text: 'Copy the long “API Read Access Token” (it starts with eyJ) and paste it below' },
];

export const tvdbSteps: Step[] = [
  { text: 'Make a TVDB account', link: 'https://thetvdb.com/auth/register' },
  { text: 'Apply for a key (free for personal use if TVDB approves it)', link: 'https://thetvdb.com/api-information/signup' },
  { text: 'Paste the key below. If yours is a subscriber key, add your PIN too' },
];
