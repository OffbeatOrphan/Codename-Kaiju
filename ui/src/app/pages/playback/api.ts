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

export interface DistributorSettings {
  kaiju_share_pct: number;
  altmount_share_pct: number;
  piece_inflight: number;
  stat_inflight: number;
  send_threshold: number;
  gate_threshold: number;
  slow_copy_sec: number;
  gate_wait_sec: number;
  retry_late_sec: number;
  silent_provider_sec: number;
  quiet_zone_ms: number;
  check_ahead: boolean;
  big_hole_pieces: number;
}

export interface DistributorSettingsState {
  settings: DistributorSettings;
  defaults: DistributorSettings;
  overrides: Partial<DistributorSettings>;
  inUse: boolean;
  warning?: string;
}

type DistributorBody = Partial<DistributorSettingsState> & { error?: string; message?: string };

const distributorWhy = (status: number, body: DistributorBody) =>
  status === 401
    ? 'You are signed out. Sign in again, then try saving.'
    : (body.error ?? body.message ?? `Codename: Kaiju answered ${status}.`);

export async function loadDistributorSettings(): Promise<DistributorSettingsState> {
  const r = await api<DistributorBody>('/api/distributor-settings');
  if (r.status !== 200 || !r.body?.settings || !r.body?.defaults) {
    throw new Error(distributorWhy(r.status, r.body ?? {}));
  }
  return {
    settings: r.body.settings,
    defaults: r.body.defaults,
    overrides: r.body.overrides ?? {},
    inUse: r.body.inUse === true,
  };
}

export async function saveDistributorSettings(settings: DistributorSettings): Promise<DistributorSettingsState> {
  const r = await api<DistributorBody>('/api/distributor-settings', { method: 'PUT', body: settings });
  if (r.status !== 200 || !r.body?.settings || !r.body?.defaults) {
    throw new Error(distributorWhy(r.status, r.body ?? {}));
  }
  return {
    settings: r.body.settings,
    defaults: r.body.defaults,
    overrides: r.body.overrides ?? {},
    inUse: r.body.inUse === true,
    warning: r.body.warning,
  };
}

export async function resetDistributorSettings(): Promise<DistributorSettingsState> {
  const r = await api<DistributorBody>('/api/distributor-settings', { method: 'DELETE' });
  if (r.status !== 200 || !r.body?.settings || !r.body?.defaults) {
    throw new Error(distributorWhy(r.status, r.body ?? {}));
  }
  return {
    settings: r.body.settings,
    defaults: r.body.defaults,
    overrides: r.body.overrides ?? {},
    inUse: r.body.inUse === true,
    warning: r.body.warning,
  };
}
