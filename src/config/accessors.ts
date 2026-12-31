/**
 * Configuration Accessors
 *
 * Exports the `config` object with getter-based accessors that read from
 * the shared configData state. This is the main Config object consumed
 * by the rest of the application.
 *
 * Environment variable overrides follow the priority:
 *   env var > config.json > hardcoded default
 */

import type { Config, SearchConfig, HealthCheckConfig, PlayConfig, FilterConfig } from '../types.js';
import { defaultResultsSettings } from './resultsSettings.js';
import { DEFAULT_ENTRY_STYLE, type EntryStyle } from './entryStyle.js';
import { configData } from './schema.js';
import { PLAY_WAIT_DEFAULTS, SLOW_CLICK } from '../play/timeoutDefaults.js';
import { tuningEnv, tuningInt, type TuningNumber } from './tuning.js';

/** Parse a value as an integer. Returns undefined if not set or invalid. */
function intOf(v: string | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse an env var as an integer. Returns undefined if not set or invalid. */
function envInt(name: string): number | undefined {
  return intOf(process.env[name]);
}

/** Validate a value against a list of allowed values. */
function oneOf<T extends string>(v: string | undefined, allowed: T[]): T | undefined {
  return v !== undefined && (allowed as string[]).includes(v) ? v as T : undefined;
}

// Export config in the format expected by the rest of the app
export const config: Config = {
  get devDiagnostics() {
    return configData.devDiagnostics === true;
  },
  get survey() {
    return configData.survey === true;
  },
  get detailedLog() {
    return configData.detailedLog === true;
  },
  get indexers() {
    return configData.indexers;
  },
  /** The TMDB and TVDB keys. The search switches are fixed (searchSwitches.ts). */
  get searchConfig(): SearchConfig {
    return configData.searchConfig || {};
  },
  get filters(): FilterConfig {
    return configData.filters || defaultResultsSettings();
  },
  get healthChecks(): HealthCheckConfig {
    const hc = configData.healthChecks;

    if (!hc) {
      return {
        providers: [],
        verifyTlsCertificates: true,
      };
    }

    return {
      ...hc,
      verifyTlsCertificates: hc.verifyTlsCertificates !== false,
    };
  },
  get entryStyle(): EntryStyle {
    return configData.entryStyle ?? DEFAULT_ENTRY_STYLE;
  },
  get searchTimeoutOverride() {
    const raw = envInt('SEARCH_TIMEOUT');
    return raw !== undefined ? Math.max(1, Math.min(45, raw)) : undefined;
  },
  get play(): PlayConfig {
    const saved = configData.play;
    // The env override is a tuning number (tuning.ts): with the dev switch off the saved setting applies.
    const whenToResolve = oneOf(tuningEnv('PLAY_WHEN_TO_RESOLVE'), ['on-results', 'on-tile-selection']) ?? saved?.whenToResolve ?? 'on-results';
    // The rest are tuning numbers: env only, with the dev switch on.
    // How many Sources the Play-time check checks at once, from the top of the list down (default 3).
    const candidateCount = Math.max(1, Math.min(10, tuningInt('PLAY_CANDIDATE_COUNT', 3)));
    const wait = (name: TuningNumber, fallback: number) => Math.max(0, Math.min(90, tuningInt(name, fallback)));
    const slowClick = typeof saved?.slowClickSeconds === 'number' && saved.slowClickSeconds >= 0 ? saved.slowClickSeconds : SLOW_CLICK.defaultSeconds;
    return {
      whenToResolve,
      candidateCount,
      waitTimes: {
        movies: wait('PLAY_MOVIES_TIMEOUT', PLAY_WAIT_DEFAULTS.movies),
        tv: wait('PLAY_TV_TIMEOUT', PLAY_WAIT_DEFAULTS.tv),
        seasonPack: wait('PLAY_SEASON_PACK_TIMEOUT', PLAY_WAIT_DEFAULTS.seasonPack),
      },
      oddNamesLookedUp: saved?.oddNamesLookedUp === 'at-play' ? 'at-play' : 'before-list',
      clickedFails: saved?.clickedFails === 'stop' ? 'stop' : 'pulse-hunt',
      // PLAY_FIRST_SOURCE_SWITCH_MS, a tuning number, overrides the saved setting with the dev switch on.
      slowClickSeconds: Math.min(SLOW_CLICK.maxSeconds, tuningInt('PLAY_FIRST_SOURCE_SWITCH_MS', slowClick * 1000, 0) / 1000),
    };
  },
};

