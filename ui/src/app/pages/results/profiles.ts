// The Device profiles over the settings API (GET/POST /api/profiles, GET /api/profiles/new-name,
// PUT/PATCH/DELETE /api/profiles/:key), through the app's one API helper (lib/api.ts). Each call gives what Codename:
// Kaiju answered, or throws its refusal in words.
import { api } from '@/lib/api';
import { fromConfig, type ResultsSettings } from './api';

/** A profile's three Results settings: the page's settings without the shared Entry style. */
export type ProfileSettings = Omit<ResultsSettings, 'entryStyle'>;

export interface Profile {
  /** Its install link's key. */
  key: string;
  name: string;
  /** The default profile: first, today's link, never deleted. */
  default: boolean;
  filters: ProfileSettings;
  createdAt: string;
  lastUsedAt?: string;
  note?: string;
}

type Raw = Omit<Profile, 'filters'> & { filters?: Partial<ResultsSettings> };
type Refusal = { error?: string; message?: string };

function refused(r: { status: number; body: unknown }): never {
  const b = (r.body ?? {}) as Refusal;
  throw new Error(r.status === 401 ? 'You are signed out. Sign in again, then try again.' : (b.error ?? b.message ?? `Codename: Kaiju answered ${r.status}.`));
}

const profileOf = (p: Raw): Profile => {
  const { entryStyle: _, ...filters } = fromConfig(p.filters, undefined);
  return { ...p, filters };
};

export async function loadProfiles(): Promise<Profile[]> {
  const r = await api<Raw[]>('/api/profiles');
  if (r.status !== 200 || !Array.isArray(r.body)) refused(r);
  return r.body.map(profileOf);
}

/** The name Add fills in: a kaiju name no profile has. */
export async function suggestName(): Promise<string> {
  const r = await api<{ name?: string }>('/api/profiles/new-name');
  if (r.status !== 200 || !r.body.name) refused(r);
  return r.body.name;
}

export async function addProfile(name: string): Promise<Profile> {
  const r = await api<Raw>('/api/profiles', { method: 'POST', body: { name } });
  if (r.status !== 200) refused(r);
  return profileOf(r.body);
}

/** Rename a profile and/or change its note (blank: none). */
export async function changeProfile(key: string, sent: { name?: string; note?: string }): Promise<Profile> {
  const r = await api<Raw>(`/api/profiles/${encodeURIComponent(key)}`, { method: 'PATCH', body: sent });
  if (r.status !== 200) refused(r);
  return profileOf(r.body);
}

/** Save a profile's three Results settings (not the default's: those go with Entry style to /api/settings). */
export async function saveProfileSettings(key: string, filters: ProfileSettings): Promise<Profile> {
  const r = await api<Raw>(`/api/profiles/${encodeURIComponent(key)}`, { method: 'PUT', body: { filters } });
  if (r.status !== 200) refused(r);
  return profileOf(r.body);
}

export async function deleteProfile(key: string): Promise<void> {
  const r = await api(`/api/profiles/${encodeURIComponent(key)}`, { method: 'DELETE' });
  if (r.status !== 200) refused(r);
}

/** A moment as the page says it: "17 Dec 2026, 14:05" in the viewer's own way. */
export const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
