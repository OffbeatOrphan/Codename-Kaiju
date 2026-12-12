// The Playback page's calls to Codename: Kaiju's settings API. The Head start is `play.whenToResolve`:
// 'on-results' starts checking when a title's list is asked for, 'on-tile-selection' only on a press of the Play entry.
// The name lookup's setting is `play.oddNamesLookedUp`: 'before-list' looks odd Source names up before the list
// goes out, 'at-play' when a Source is about to play.
import { api } from '@/lib/api';

export interface Playback {
  headStart: boolean;
  /** The NZBs a Head start grabs for a title: the Sources checked at once. */
  downloads: number;
  /** When odd Source names are looked up: before the list goes out (the default), or when a Source is about to play. */
  oddNamesLookedUp: 'before-list' | 'at-play';
}

type ConfigBody = { play?: { whenToResolve?: string; oddNamesLookedUp?: string }; headStartDownloads?: number; error?: string; message?: string };

const fromConfig = (c: ConfigBody): Playback => ({
  headStart: c.play?.whenToResolve !== 'on-tile-selection',
  downloads: c.headStartDownloads ?? 3,
  oddNamesLookedUp: c.play?.oddNamesLookedUp === 'at-play' ? 'at-play' : 'before-list',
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

/** Save the Head start; resolves with what Codename: Kaiju now holds. */
export async function saveHeadStart(on: boolean): Promise<Playback> {
  const r = await api<ConfigBody>('/api/settings', { method: 'PUT', body: { play: { whenToResolve: on ? 'on-results' : 'on-tile-selection' } } });
  if (r.status !== 200) throw new Error(why(r.status, r.body));
  return fromConfig(r.body);
}
