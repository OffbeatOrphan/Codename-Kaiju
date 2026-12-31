// The Playback page's calls to Codename: Kaiju's settings API. The Ambush is `play.whenToResolve`:
// 'on-results' starts checking when a title's list is asked for, 'on-tile-selection' only on a press of the Play entry.
// The name lookup's setting is `play.oddNamesLookedUp`: 'before-list' looks odd Source names up before the list
// goes out, 'at-play' when a Source is about to play. A clicked entry that fails or is slow: `play.clickedFails`,
// `play.slowClickSeconds`. Entry style (`entryStyle`) is shared by every Biome.
import { api } from '@/lib/api';
import { SLOW_CLICK } from './slowClick';

/** The ready-made entry styles (src/config/entryStyle.ts). */
export const ENTRY_STYLES = ['detailed', 'compact', 'releaseName'] as const;
export type EntryStyle = (typeof ENTRY_STYLES)[number];

/** One entry as a player gets it: the left column's `name` and the lines beside it. */
export type EntryPreview = { name: string; title: string };

export interface Playback {
  headStart: boolean;
  /** The NZBs a Ambush grabs for a title: the Sources checked at once. */
  downloads: number;
  /** When odd Source names are looked up: before the list goes out (the default), or when a Source is about to play. */
  oddNamesLookedUp: 'before-list' | 'at-play';
  /** A clicked entry that fails: Pulse Hunt takes over (the default), or nothing else plays. */
  clickedFails: 'pulse-hunt' | 'stop';
  /** The seconds a clicked entry is waited for alone before Pulse Hunt's next Source is prepared beside it. */
  slowClickSeconds: number;
  /** How each stream list entry reads in a player, shared by every Biome. */
  entryStyle: EntryStyle;
}

type ConfigBody = {
  play?: { whenToResolve?: string; oddNamesLookedUp?: string; clickedFails?: string; slowClickSeconds?: number };
  headStartDownloads?: number;
  entryStyle?: string;
  error?: string;
  message?: string;
};

const fromConfig = (c: ConfigBody): Playback => ({
  headStart: c.play?.whenToResolve !== 'on-tile-selection',
  downloads: c.headStartDownloads ?? 3,
  oddNamesLookedUp: c.play?.oddNamesLookedUp === 'at-play' ? 'at-play' : 'before-list',
  clickedFails: c.play?.clickedFails === 'stop' ? 'stop' : 'pulse-hunt',
  slowClickSeconds: c.play?.slowClickSeconds ?? SLOW_CLICK.defaultSeconds,
  entryStyle: ENTRY_STYLES.includes(c.entryStyle as EntryStyle) ? (c.entryStyle as EntryStyle) : 'detailed',
});

const why = (status: number, body: ConfigBody) =>
  status === 401 ? 'you are signed out. Sign in again, then switch it.' : (body.message ?? body.error ?? `Codename: Kaiju answered ${status}.`);

/** The saved settings. */
export async function loadPlayback(): Promise<Playback> {
  const r = await api<ConfigBody>('/api/config');
  if (r.status !== 200) throw new Error(why(r.status, r.body));
  return fromConfig(r.body);
}

/** Save when odd Source names are looked up; resolves with what Codename: Kaiju now holds. */
export async function saveOddNamesLookedUp(when: Playback['oddNamesLookedUp']): Promise<Playback> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { play: { oddNamesLookedUp: when } } });
  if (r.status !== 200) throw new Error(why(r.status, r.body));
  return fromConfig(r.body);
}

/** Save what a clicked entry that fails does; resolves with what Codename: Kaiju now holds. */
export async function saveClickedFails(clickedFails: Playback['clickedFails']): Promise<Playback> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { play: { clickedFails } } });
  if (r.status !== 200) throw new Error(why(r.status, r.body));
  return fromConfig(r.body);
}

/** Save how long a slow clicked entry is waited for alone; resolves with what Codename: Kaiju now holds. */
export async function saveSlowClickSeconds(slowClickSeconds: number): Promise<Playback> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { play: { slowClickSeconds } } });
  if (r.status !== 200) throw new Error(why(r.status, r.body));
  return fromConfig(r.body);
}

/** Save the Ambush; resolves with what Codename: Kaiju now holds. */
export async function saveHeadStart(on: boolean): Promise<Playback> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { play: { whenToResolve: on ? 'on-results' : 'on-tile-selection' } } });
  if (r.status !== 200) throw new Error(why(r.status, r.body));
  return fromConfig(r.body);
}

/** Save how each stream list entry reads; resolves with what Codename: Kaiju now holds. */
export async function saveEntryStyle(entryStyle: EntryStyle): Promise<Playback> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { entryStyle } });
  if (r.status !== 200) throw new Error(r.status === 401 ? 'You are signed out. Sign in again, then save.' : (r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`));
  return fromConfig(r.body);
}

/** Each style's made-up list, written by the server as a real stream list is (GET /api/entry-styles). */
export async function loadEntryPreviews(): Promise<Record<EntryStyle, EntryPreview[]>> {
  const r = await api<{ previews?: Record<EntryStyle, EntryPreview[]>; error?: string; message?: string }>('/api/entry-styles');
  if (r.status === 200 && r.body.previews) return r.body.previews;
  throw new Error(r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`);
}
