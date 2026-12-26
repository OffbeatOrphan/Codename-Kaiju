/**
 * Device profiles: a Biome's answers (`picks`) for one screen, chosen by the install link's key, and beside them the
 * three old settings it goes by until it has them (resultsSettings.ts), which nothing changes any more. Each of a user's
 * manifests (users.json) is one profile; the default is the one of the first key (the link setup made, or the one installed
 * before the upgrade: never chosen by its name, which can change), whose settings are config.json's `filters` (today's
 * place, which the Expected settings read), and every other keeps its own on its manifest record. Everything else a list
 * uses (the search, its cache, every learned mark) is shared.
 *
 *  - `resultsSettingsFor(key)`: the settings a list asked through that key is filtered and sorted by.
 *  - `profilesOf`, `addProfile`, `newProfileName`, `saveProfilePicks`, `changeProfile`, `deleteProfile`:
 *    the settings API's (src/routes/profiles.ts).
 *  - `defaultProfileSetUp`: whether the default's questions are answered, for the first set-up.
 *  - `rememberPlayerAddress`, `linksOf`: the address each profile's player last used, for the Install page's rows and
 *    their address warnings (src/routes/install.ts).
 */

import crypto from 'node:crypto';
import { addManifest, changeManifest, getManifests, getUserByManifestKey, manifestEverNamed, removeManifest, renewManifestKey } from '../auth/auth.js';
import { config, configData, updateSettings } from './index.js';
import { PROFILE_NAME_MAX, pickKaijuName } from './profileNames.js';
import { defaultResultsSettings, withPicks, withoutPicks } from './resultsSettings.js';
import { picksProblem, type BiomePicks } from '../biome/picks.js';
import type { FilterConfig, Manifest } from '../types.js';

export interface DeviceProfile {
  /** The install link's key: `/stremio/<key>/manifest.json`. */
  key: string;
  name: string;
  /** The default profile: today's link, never deleted. */
  default: boolean;
  /** Its three old settings, without the answers. */
  filters: FilterConfig;
  /** Whether its questions are answered; until then its list goes by the three. */
  setUp: boolean;
  /** Its answers; absent when it is not set up. */
  picks?: BiomePicks;
  createdAt: string;
  lastUsedAt?: string;
  /** The owner's free-text note; absent when none. */
  note?: string;
}

export { PROFILE_NAME_MAX };

/** A profile's note: at most this many characters. */
export const PROFILE_NOTE_MAX = 1000;

/** A profile's manifest record and whether it is the default: the one place that says which profile is the default (the
 *  first manifest) and where its settings live (config.json's `filters`; every other's on its manifest). */
interface Found { manifest: Manifest; isDefault: boolean }

/** One of the user's profiles by its install key; none when the user has no such profile. */
function findProfile(userId: string, key: string): Found | undefined {
  const manifests = getManifests(userId);
  const i = manifests.findIndex(m => m.id === key);
  return i < 0 ? undefined : { manifest: manifests[i], isDefault: i === 0 };
}

/** A profile's own settings: the three, with its answers beside them when it is set up. The default's are in config.json,
 *  every other's on its manifest record. Answers that are not right (a file changed by hand) count as none. */
function settingsOf({ manifest, isDefault }: Found): FilterConfig {
  const saved: FilterConfig = (isDefault ? config.filters : manifest.filters) ?? defaultResultsSettings();
  return saved.picks !== undefined && picksProblem(saved.picks) ? withoutPicks(saved) : saved;
}

const profileOf = (found: Found): DeviceProfile => {
  const m = found.manifest;
  const settings = settingsOf(found), { picks } = settings;
  return {
    key: m.id, name: m.name, default: found.isDefault, filters: withoutPicks(settings), setUp: !!picks, ...(picks ? { picks } : {}),
    createdAt: m.createdAt, ...(m.lastUsedAt ? { lastUsedAt: m.lastUsedAt } : {}), ...(m.note ? { note: m.note } : {}),
  };
};

/** A user's Device profiles, the default first. */
export function profilesOf(userId: string): DeviceProfile[] {
  return getManifests(userId).map((manifest, i) => profileOf({ manifest, isDefault: i === 0 }));
}

/** Whether the default profile's questions are answered: the first set-up's Biome step (src/setup/setupState.ts). */
export function defaultProfileSetUp(): boolean {
  return !!settingsOf({ manifest: {} as Manifest, isDefault: true }).picks;
}

/** The settings a list asked through `manifestKey` follows: its profile's. A key that is no profile's (a test's
 *  stand-in) gets the default's. */
export function resultsSettingsFor(manifestKey: string): FilterConfig {
  const user = getUserByManifestKey(manifestKey);
  const found = user && findProfile(user.id, manifestKey);
  return settingsOf(found ?? { manifest: {} as Manifest, isDefault: true });
}

/** What a search's cache and late answers are kept under for `manifestKey`: its user, so every profile of one user
 *  shares them (a key that is no profile's: itself). */
export function searchScopeOf(manifestKey: string): string {
  return getUserByManifestKey(manifestKey)?.id ?? manifestKey;
}

/** A profile's name as typed, or refused in words. */
function nameOf(userId: string, typed: unknown, except?: string): string {
  const name = typeof typed === 'string' ? typed.trim() : '';
  if (!name) throw new Error('Give the Biome a name.');
  if (name.length > PROFILE_NAME_MAX) throw new Error(`A Biome's name has at most ${PROFILE_NAME_MAX} characters.`);
  if (getManifests(userId).some(m => m.id !== except && m.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`There is already a Biome named "${name}".`);
  }
  return name;
}

/** The name a profile added with none gets: a kaiju name none of the user's profiles has (src/config/profileNames.ts). */
export function newProfileName(userId: string): string {
  return pickKaijuName(getManifests(userId).map(m => m.name));
}

/** A new profile, not set up, with a fresh install key and Codename: Kaiju's own three old settings. With no name
 *  (absent or blank) it gets a kaiju name (newProfileName); a typed one is kept as typed, or refused in words. */
export function addProfile(userId: string, typed: unknown): DeviceProfile {
  const blank = typed == null || (typeof typed === 'string' && !typed.trim());
  const name = blank ? newProfileName(userId) : nameOf(userId, typed);
  const made = addManifest(userId, { id: crypto.randomUUID(), name, createdAt: new Date().toISOString(), filters: defaultResultsSettings() });
  if (!made) throw new Error('No such user.');
  return profileOf({ manifest: made, isDefault: false });
}

/** Save one profile's answers, whole, or refuse them in words; its three old settings stay as they are. Null: the user
 *  has no such profile. */
export function saveProfilePicks(userId: string, key: string, sent: unknown): DeviceProfile | null {
  const found = findProfile(userId, key);
  if (!found) return null;
  const problem = picksProblem(sent);
  if (problem) throw new Error(problem);
  const picks = sent as BiomePicks;
  if (found.isDefault) {
    updateSettings({ picks });
    return profileOf(found);
  }
  const saved = changeManifest(userId, key, m => { m.filters = withPicks(m.filters ?? defaultResultsSettings(), picks); });
  return saved && profileOf({ manifest: saved, isDefault: false });
}

/** A profile's note as typed (trimmed; blank: none), or refused in words. */
function noteOf(typed: unknown): string {
  if (typeof typed !== 'string') throw new Error('A note is text.');
  const note = typed.trim();
  if (note.length > PROFILE_NOTE_MAX) throw new Error(`A Biome's note has at most ${PROFILE_NOTE_MAX} characters.`);
  return note;
}

/** Rename a profile, the default too (it stays the default: that is its place, first, never its name), and/or change
 *  its note; whichever of `name` and `note` is sent. Refused in words as Add refuses a name. Null: no such profile. */
export function changeProfile(userId: string, key: string, sent: { name?: unknown; note?: unknown }): DeviceProfile | null {
  const found = findProfile(userId, key);
  if (!found) return null;
  const name = sent.name === undefined ? undefined : nameOf(userId, sent.name, key);
  const note = sent.note === undefined ? undefined : noteOf(sent.note);
  const saved = changeManifest(userId, key, m => {
    if (name !== undefined) m.name = name;
    if (note === '') delete m.note;
    else if (note !== undefined) m.note = note;
  });
  return saved && profileOf({ manifest: saved, isDefault: found.isDefault });
}

/** Delete a profile: its link stops working at once, with no fallback to the default. `ended` runs with the deleted
 *  key, to stop what that link has under way. The default is refused in words. False: no such profile. */
export function deleteProfile(userId: string, key: string, ended: (key: string) => void = () => {}): boolean {
  const found = findProfile(userId, key);
  if (!found) return false;
  if (found.isDefault) throw new Error("The default Biome can't be deleted: the links your devices already use go through it.");
  const removed = removeManifest(userId, key);
  if (!removed) return false;
  ended(key);
  return true;
}

/** Replace a profile's install key, the default's too: its place, name, note and settings stay, the old link answers
 *  nothing from now on. `ended` runs with the old key, to stop what that link has under way. Null: no such profile. */
export function renewProfileLink(userId: string, key: string, ended: (oldKey: string) => void = () => {}): DeviceProfile | null {
  const found = findProfile(userId, key);
  if (!found) return null;
  const made = renewManifestKey(userId, key);
  if (!made) return null;
  ended(key);
  return profileOf({ manifest: made, isDefault: found.isDefault });
}

/** Keep the address a player reached the add-on at through `manifestKey`, as that profile's, when it changed.
 *  A profile's first seen address is written at once so it survives a restart; later changes coalesce onto the
 *  deferred users.json save so alternating players on one profile never rewrite the file on every request. */
export function rememberPlayerAddress(manifestKey: string, address: string): void {
  const user = getUserByManifestKey(manifestKey);
  const manifest = user?.manifests.find(m => m.id === manifestKey);
  if (!user || !manifest || manifest.playerAddress === address) return;
  const deferSave = manifest.playerAddress !== undefined;
  changeManifest(user.id, manifestKey, m => { m.playerAddress = address; }, { deferSave });
}

/** A profile as the Install page shows it: its name, whether it is the default, and the address its player last used. */
export interface ProfileLink {
  key: string;
  name: string;
  default: boolean;
  playerAddress?: string;
}

/** A user's profiles for the Install page, the default first. The default's player address, until its player is heard
 *  again, is the one kept for the whole app before Device profiles: then there was only its link. */
export function linksOf(userId: string): ProfileLink[] {
  const manifests = getManifests(userId);
  return profilesOf(userId).map((p, i) => {
    const m = manifests[i];
    const playerAddress = m.playerAddress ?? (p.default ? configData.playerAddress : undefined);
    return { key: p.key, name: p.name, default: p.default, ...(playerAddress ? { playerAddress } : {}) };
  });
}

/** The current name of the profile with this install key, or that had it before its link was replaced; none when no
 *  profile has or had it (a deleted one). */
export function profileNameOf(manifestKey: string): string | undefined {
  return manifestEverNamed(manifestKey)?.name;
}
