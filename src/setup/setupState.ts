/**
 * First-time setup's state: which parts have passed, whether Install is unlocked, and the address
 * of the first unfinished step, so a reload or a later visit resumes there.
 *
 * It is read from what Codename: Kaiju keeps, not stored apart: the settings app saves a connection (provider, TMDB key,
 * indexer, TVDB key) only after its test passes, so a saved one is a passed one; the Biome has passed when the default
 * Biome's questions are answered. An install with no `setupFinished` counts as set up, and one that is set up stays so
 * without those answers: it may be older than the questions.
 */

import { config, configData, saveConfigFile, appProvider } from '../config/index.js';
import { defaultProfileSetUp } from '../config/deviceProfiles.js';

export type SetupPart = 'login' | 'provider' | 'tmdb' | 'indexer' | 'tvdb' | 'biome';
/** The parts Install waits for, in the order setup asks for them: Connect's three, then the Biome. */
const REQUIRED: SetupPart[] = ['provider', 'tmdb', 'indexer', 'biome'];

export interface SetupState {
  passed: Record<SetupPart, boolean>;
  /** Required parts not passed yet, in setup's order. */
  needed: SetupPart[];
  /** Install's link may show: setup's required parts passed, or setup is done. */
  installUnlocked: boolean;
  finished: boolean;
  /** Where setup goes on: the first unfinished step, or Status once setup is done. */
  next: string;
}

/** Codename: Kaiju has its one Usenet provider (`appProvider`; the Yamata Reactor gets the same one). */
export function hasMainProvider(): boolean {
  return !!appProvider(configData.healthChecks?.providers ?? []);
}

/**
 * Whether the settings of a copy that was set up are gone: there is a login, config.json holds nothing of the viewer's, and
 * it lacks the mark a new copy's setup makes with the login (markSetupStarted). A missing config.json is made anew
 * at start (scripts/docker-entrypoint.sh), so this is how a lost one looks.
 */
export function settingsEmptied(hasLogin: boolean): boolean {
  const { tmdbApiKey, tvdbApiKey } = config.searchConfig ?? {};
  return hasLogin && configData.setupFinished === undefined && config.indexers.length === 0
    && !configData.healthChecks?.providers?.length && !tmdbApiKey && !tvdbApiKey;
}

export function getSetupState(hasLogin: boolean): SetupState {
  const passed: Record<SetupPart, boolean> = {
    login: hasLogin,
    provider: hasMainProvider(),
    tmdb: !!configData.searchConfig?.tmdbApiKey,
    indexer: (configData.indexers ?? []).some(i => i.enabled !== false),
    tvdb: !!configData.searchConfig?.tvdbApiKey,
    biome: defaultProfileSetUp(),
  };
  const needed = REQUIRED.filter(p => !passed[p]);
  const finished = hasLogin && configData.setupFinished !== false;
  // Locked only while setup runs. An install that is set up already plays, though it may have no TMDB key
  // (an upgrade): its Install page must give the link.
  const installUnlocked = hasLogin && (needed.length === 0 || finished);
  const next = !hasLogin ? '/setup/login'
    : finished ? '/status'
    : needed.length === 0 ? '/setup/try'
    : needed[0] === 'biome' ? '/setup/biome'
    : '/setup/connect';
  return { passed, needed, installUnlocked, finished, next };
}

/** Setup's last step was reached: from now on `/` opens Status. */
export function markSetupFinished(): void {
  configData.setupFinished = true;
  saveConfigFile(configData);
}

/** A fresh install's login was just made: setup has begun and is not finished until its last step. */
export function markSetupStarted(): void {
  configData.setupFinished = false;
  saveConfigFile(configData);
}
