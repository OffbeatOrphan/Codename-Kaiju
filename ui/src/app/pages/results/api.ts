// The Results settings over the settings API: read from GET /api/config, saved with PUT /api/settings
// { filters, entryStyle },
// through the app's one API helper (lib/api.ts: the login's token, and a 401 signs the page out).
import { api } from '@/lib/api';

/** What the page edits, under the server's names (src/config/resultsSettings.ts). */
export interface ResultsSettings {
  /** What to prefer, in order: quality (resolution), videoTag (source), size, visualTag (HDR), audioTag (audio). */
  sortOrder: string[];
  /** The resolutions set to false are hidden. */
  enabledPriorities: { resolution: Record<string, boolean> };
  /** Entries per resolution; absent for no limit. */
  maxStreamsPerResolution?: number;
  /** How each stream list entry reads in a player. */
  entryStyle: EntryStyle;
}

/** The ready-made entry styles (src/config/entryStyle.ts). */
export const ENTRY_STYLES = ['detailed', 'compact', 'releaseName'] as const;
export type EntryStyle = (typeof ENTRY_STYLES)[number];

/** One entry as a player gets it: the left column's `name` and the lines beside it. */
export type EntryPreview = { name: string; title: string; resolution: string };

export const PREFER_DEFAULT = ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'];

/** The saved settings as the page shows them (a config that never set them gets the defaults). */
export function fromConfig(f: Partial<ResultsSettings> | undefined, style: unknown): ResultsSettings {
  const order = Array.isArray(f?.sortOrder) ? f.sortOrder.filter((k) => PREFER_DEFAULT.includes(k)) : [];
  const out: ResultsSettings = {
    sortOrder: [...new Set([...order, ...PREFER_DEFAULT])],
    enabledPriorities: { resolution: { ...(f?.enabledPriorities?.resolution ?? {}) } },
    entryStyle: ENTRY_STYLES.includes(style as EntryStyle) ? (style as EntryStyle) : 'detailed',
  };
  if (typeof f?.maxStreamsPerResolution === 'number') out.maxStreamsPerResolution = f.maxStreamsPerResolution;
  return out;
}

type Answer = { filters?: Partial<ResultsSettings>; entryStyle?: string; error?: string; message?: string };

/** The answer's settings, or its words when Codename: Kaiju refused or didn't answer. */
function settingsOf(r: { status: number; body: Answer }): ResultsSettings {
  if (r.status === 200) return fromConfig(r.body.filters, r.body.entryStyle);
  throw new Error(r.status === 401 ? 'You are signed out. Sign in again, then save.' : (r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`));
}

export async function loadResults(): Promise<ResultsSettings> {
  return settingsOf(await api<Answer>('/api/config'));
}

export async function saveResults(s: ResultsSettings): Promise<ResultsSettings> {
  const { entryStyle, ...filters } = s;
  return settingsOf(await api<Answer>('/api/settings', { method: 'PUT', body: { filters, entryStyle } }));
}

/** Each style's made-up list, written by the server as a real stream list is (GET /api/entry-styles). */
export async function loadEntryPreviews(): Promise<Record<EntryStyle, EntryPreview[]>> {
  const r = await api<{ previews?: Record<EntryStyle, EntryPreview[]>; error?: string; message?: string }>('/api/entry-styles');
  if (r.status === 200 && r.body.previews) return r.body.previews;
  throw new Error(r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`);
}
