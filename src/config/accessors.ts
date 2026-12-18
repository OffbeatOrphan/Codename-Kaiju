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
import { DEFAULT_INDEXER_TIMEOUT_SECONDS, DEFAULT_ALTMOUNT_CATEGORY } from '../types.js';
import { configData } from './schema.js';
import { PLAY_WAIT_DEFAULTS } from '../play/timeoutDefaults.js';
import { DEFAULT_HEALTH_CHECK_CONNECTION_CAP } from '../health/nntpConnection.js';
import { tuningEnv, tuningInt, type TuningNumber } from './tuning.js';

/** Parse a 'true'/'false' env var string. Returns undefined if not set. */
function envBool(name: string): boolean | undefined {
  const v = process.env[name];
  if (v === undefined || v === '') return undefined;
  return v.toLowerCase() === 'true' || v === '1';
}

/** Return env var value if set (non-empty), otherwise undefined. */
function envStr(name: string): string | undefined {
  const v = process.env[name];
  return v !== undefined && v !== '' ? v : undefined;
}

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

/** Validate an env var against a list of allowed values. */
function envEnum<T extends string>(name: string, allowed: T[]): T | undefined {
  return oneOf(envStr(name), allowed);
}

// Export config in the format expected by the rest of the app
export const config: Config = {
  get devDiagnostics() {
    return configData.devDiagnostics === true;
  },
  get detailedLog() {
    return configData.detailedLog === true;
  },
  get indexers() {
    return configData.indexers;
  },
  get altmountUrl() {
    return envStr('ALTMOUNT_URL') || configData.altmountUrl;
  },
  get altmountApiKey() {
    return envStr('ALTMOUNT_API_KEY') || configData.altmountApiKey;
  },
  get altmountCategory() {
    return envStr('ALTMOUNT_CATEGORY') || configData.altmountCategory || DEFAULT_ALTMOUNT_CATEGORY;
  },
  get altmountPrepareTimeout() {
    // A tuning number: env only, with the dev switch on.
    return Math.max(1, tuningInt('ALTMOUNT_PREPARE_TIMEOUT', 300));
  },
  get proxyMode() {
    return envEnum('PROXY_MODE', ['disabled', 'http']) || configData.proxyMode || 'disabled';
  },
  get proxyUrl() {
    return envStr('PROXY_URL') || configData.proxyUrl;
  },
  get proxyIndexers() {
    return configData.proxyIndexers;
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
      const defaults: HealthCheckConfig = {
        providers: [],
        maxTotalConnections: DEFAULT_HEALTH_CHECK_CONNECTION_CAP,
        verifyTlsCertificates: true,
      };
      // Inject env-based NNTP provider if configured
      const envHost = envStr('HEALTH_CHECK_NNTP_HOST');
      if (envHost) {
        defaults.providers = [{
          id: 'env-provider',
          name: 'Primary Provider (env)',
          host: envHost,
          port: envInt('HEALTH_CHECK_NNTP_PORT') ?? 563,
          useTLS: envBool('HEALTH_CHECK_NNTP_TLS') ?? true,
          username: envStr('HEALTH_CHECK_NNTP_USER') ?? '',
          password: envStr('HEALTH_CHECK_NNTP_PASS') ?? '',
          enabled: true,
          type: 'pool',
        }];
      }
      return defaults;
    }

    // Build the result with defaults
    const result: HealthCheckConfig = {
      ...hc,
      maxTotalConnections: hc.maxTotalConnections ?? DEFAULT_HEALTH_CHECK_CONNECTION_CAP,
      verifyTlsCertificates: hc.verifyTlsCertificates !== false,
    };

    // Inject env-based NNTP provider (prepended so it takes priority)
    const envHost = envStr('HEALTH_CHECK_NNTP_HOST');
    if (envHost) {
      const envProvider = {
        id: 'env-provider',
        name: 'Primary Provider (env)',
        host: envHost,
        port: envInt('HEALTH_CHECK_NNTP_PORT') ?? 563,
        useTLS: envBool('HEALTH_CHECK_NNTP_TLS') ?? true,
        username: envStr('HEALTH_CHECK_NNTP_USER') ?? '',
        password: envStr('HEALTH_CHECK_NNTP_PASS') ?? '',
        enabled: true,
        type: 'pool' as const,
      };
      // Replace if already injected, otherwise prepend
      const existing = result.providers.findIndex(p => p.id === 'env-provider');
      if (existing >= 0) {
        result.providers[existing] = envProvider;
      } else {
        result.providers = [envProvider, ...result.providers];
      }
    }

    return result;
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
    return {
      whenToResolve,
      candidateCount,
      waitTimes: {
        movies: wait('PLAY_MOVIES_TIMEOUT', PLAY_WAIT_DEFAULTS.movies),
        tv: wait('PLAY_TV_TIMEOUT', PLAY_WAIT_DEFAULTS.tv),
        seasonPack: wait('PLAY_SEASON_PACK_TIMEOUT', PLAY_WAIT_DEFAULTS.seasonPack),
      },
      healthCheckIndexers: saved?.healthCheckIndexers,
      oddNamesLookedUp: saved?.oddNamesLookedUp === 'at-play' ? 'at-play' : 'before-list',
    };
  },
};

