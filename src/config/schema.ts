/**
 * Configuration Schema & File I/O
 *
 * Defines the ConfigData interface, manages loading/saving the config JSON,
 * and exports the shared configData state used by all other config modules.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { UsenetIndexer, UsenetProvider, SearchConfig, FilterConfig } from '../types.js';
import { DEFAULT_INDEXER_TIMEOUT_SECONDS } from '../types.js';
import type { EntryStyle } from './entryStyle.js';
import { keepOutOfLog } from '../utils/appLog.js';
import { replaceFile } from '../utils/replaceFile.js';
import { wholeJson } from '../utils/wholeJson.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const CONFIG_FILE = path.join(__dirname, '..', '..', 'config', 'config.json');
/** The Installer's helper's file, beside config.json: the computer's facts it leaves for Codename: Kaiju (src/setup/helperFile.ts). */
export const HELPER_FILE = path.join(path.dirname(CONFIG_FILE), 'helper.json');
/** The Kaiju Version Helper's file naming the newest Version, beside config.json (src/setup/newestVersion.ts). */
export const NEWEST_VERSION_FILE = path.join(path.dirname(CONFIG_FILE), 'newest-version.json');
/** The "playing" file, beside config.json: there while a video is being sent (src/play/playingFile.ts). */
export const PLAYING_FILE = path.join(path.dirname(CONFIG_FILE), 'playing');

/** The Distributor's numbers, those that were set (the others default to distributor/internal/settings). Tuned on the Playback page under Distributor Tuning. */
export interface DistributorSettings {
  kaiju_share_pct?: number;
  altmount_share_pct?: number;
  piece_inflight?: number;
  stat_inflight?: number;
  send_threshold?: number;
  gate_threshold?: number;
  slow_copy_sec?: number;
  gate_wait_sec?: number;
  retry_late_sec?: number;
  silent_provider_sec?: number;
  quiet_zone_ms?: number;
  check_ahead?: boolean;
  big_hole_pieces?: number;
}

export interface ConfigData {
  /**
   * The dev switch: off by default, on only in development.
   * Every diagnostic line and field goes behind it; with it off, Codename: Kaiju logs exactly what a release logs.
   */
  devDiagnostics?: boolean;
  /** Field Notes (Status page), off by default: the log names titles, releases and usernames (src/utils/appLog.ts). */
  detailedLog?: boolean;
  indexers: UsenetIndexer[];
  altmountUrl?: string;
  altmountApiKey?: string;
  altmountCategory?: string;
  /**
   * The built-in AltMount's login Codename: Kaiju made on first start, the id of the provider it wrote
   * there and a digest of what it wrote (AltMount never returns a provider's password). `settingsSig`: a digest of AltMount's
   * own settings as last written and read back (the Distributor in use). Never sent to the UI.
   */
  altmountBuiltIn?: { username: string; password: string; providerId?: string; providerSig?: string; settingsSig?: string };
  /**
   * The Distributor's login for AltMount, never sent to the UI (kept here because AltMount keeps its own copy), and its
   * numbers.
   */
  distributor?: {
    altmountLogin?: { username: string; password: string };
    settings?: DistributorSettings;
  };
  /**
   * First-time setup: false from the moment a fresh install's login is made until setup ends. An install
   * without it counts as set up.
   */
  setupFinished?: boolean;
  /**
   * The address other devices reach Codename: Kaiju at, saved on the Install page when it couldn't tell (opened at localhost
   * in a container with no BASE_URL). It counts as BASE_URL does; BASE_URL wins when both are set.
   */
  baseUrl?: string;
  /** Addresses the settings also open at, such as one behind a reverse proxy, approved on the Account page: each a host,
   *  with its port when it has one (src/setup/settingsAddress.ts). */
  approvedAddresses?: string[];
  /**
   * The address a player last reached Codename: Kaiju's add-on at, kept before Device profiles: each profile now keeps its
   * own (its manifest's `playerAddress`). Read only as the default profile's until its player is heard again.
   */
  playerAddress?: string;
  /** The highest Version the user said Not now to, or that was gone back from: the line on every page comes back only for a higher one. */
  notNowVersion?: string;
  proxyMode?: 'disabled' | 'http';
  proxyUrl?: string;
  proxyIndexers?: Record<string, boolean>;
  searchConfig?: SearchConfig;
  entryStyle?: EntryStyle;
  filters?: FilterConfig;
  // The list-time check settings (enabled, mode, sample count, Smart/Fixed, hideBlocked,
  // maxConnections, healthCheckIndexers) were deleted; an old config loses them at startup.
  healthChecks?: {
    providers: UsenetProvider[];
    // Legacy single-provider fields (auto-migrated to providers array)
    usenetHost?: string;
    usenetPort?: number;
    useTLS?: boolean;
    usenetUsername?: string;
    usenetPassword?: string;
    maxTotalConnections?: number;
    verifyTlsCertificates?: boolean;
  };
  // The old group's other settings (main switch, presets, preference mode, wait times, Sources checked at once,
  // articles to sample, archive switch) were deleted; an old config loses them at startup.
  play?: {
    whenToResolve?: 'on-results' | 'on-tile-selection';
    healthCheckIndexers?: Record<string, boolean>;
    /** When odd names are looked up: before the list goes out (the default) or when a Source is about to play. */
    oddNamesLookedUp?: 'before-list' | 'at-play';
  };

  // One-time stats hygiene migration: purges the synthetic "WebDAV Library"
  // row and merges case-variant indexer rows. Bumps once on update; never
  // runs again.
  staleIndexerStatsCleanupVersion?: number;
  /** The one-time move to the Ambush's whenToResolve has run (headStartMigration.ts). */
  headStartMigrated?: boolean;
}

/** A config.json that is there but can't be read is no new copy, as users.json isn't (src/auth/auth.ts): nothing is written
 *  over it, a copy of it is kept beside it, and the settings and links stay closed. */
const CONFIG_UNREADABLE = 'Codename: Kaiju can\'t read its settings file, config/config.json, so its settings and install links stay closed. It has left it as it is: mend or restore the file, then restart Codename: Kaiju.';
let unreadable: string | null = null;
/** Why the settings are closed, in words for the page, or null when config.json was read. */
export const configUnreadable = (): string | null => unreadable;

/** The file's settings, or why they are none. */
function parseConfig(bytes: Buffer): ConfigData | string {
  const json = wholeJson(bytes);
  if ('wrong' in json) return json.wrong;
  const read = json.value;
  if (!read || typeof read !== 'object' || Array.isArray(read)) return 'it is not a settings file';
  const { indexers } = read as Partial<ConfigData>;
  if (indexers !== undefined && indexers !== null && !Array.isArray(indexers)) return 'its indexers are not a list';
  return { ...read, indexers: indexers ?? [] };
}

/** Keeps a copy of the damaged file beside it, named by what it holds, so a restart makes no second one. Its name, or null. */
function keepDamaged(bytes: Buffer): string | null {
  const copy = `${CONFIG_FILE}.unreadable-${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`;
  try {
    replaceFile(copy, bytes, 0o600);
    return path.basename(copy);
  } catch (error) {
    console.error(`⚠️  No copy of the damaged config.json could be kept: ${(error as Error).message}`);
    return null;
  }
}

function loadConfigFile(): ConfigData {
  let copy: string | null = null, why: string;
  try {
    const bytes = fs.readFileSync(CONFIG_FILE);
    const read = parseConfig(bytes);
    if (typeof read !== 'string') return read;
    why = read;
    copy = keepDamaged(bytes);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return { indexers: [] }; // a new copy
    why = message;
  }
  unreadable = `${CONFIG_UNREADABLE} What is wrong with it: ${why}.${copy ? ` A copy of it is in config/${copy}.` : ''}`;
  console.error(`\n❌ ${unreadable}\n`);
  return { indexers: [] }; // in memory only: saveConfigFile refuses
}

/** Save config.json, whole or not at all (src/utils/replaceFile.ts). */
export function saveConfigFile(data: ConfigData): void {
  if (unreadable) throw new Error(unreadable); // never over a file that could not be read
  try {
    replaceFile(CONFIG_FILE, JSON.stringify(data, null, 2), 0o600);
  } catch (error) {
    console.error('Error saving config file:', error);
    throw new Error('Failed to save configuration');
  }
}

/**
 * Make a change to configData that ends in saveConfigFile all or nothing: when anything in it throws (the write to a
 * read-only or full config folder), configData is put back, in place, as it was before, so a save the caller is told
 * failed is never left live until a restart.
 */
export function changeConfig<T>(change: () => T): T {
  const before = structuredClone(configData);
  try {
    return change();
  } catch (error) {
    for (const k of Object.keys(configData)) delete (configData as unknown as Record<string, unknown>)[k];
    Object.assign(configData, before);
    throw error;
  }
}

/**
 * The shared mutable config state.
 * All modules import this and read/write it directly.
 */
export let configData: ConfigData = loadConfigFile();
keepOutOfLog(() => ({ settings: configData }));

// Initialize config (write default to disk if no config file exists yet)
if (!unreadable && !fs.existsSync(CONFIG_FILE)) {
  const configDir = path.dirname(CONFIG_FILE);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  try {
    saveConfigFile(configData);
    console.log('✅ Created default config.json');
  } catch {
    console.warn('⚠️ Could not write default config.json (will use in-memory defaults until first save)');
  }
}

// Log active environment variable overrides at startup: the user settings env can set. The tuning numbers have
// their own line (tuning.ts, config/index.ts), since they follow the dev switch.
const ENV_OVERRIDES: readonly string[] = [
  'CODENAME_KAIJU_USER_AGENT',
  'SEARCH_TIMEOUT',
  'PROXY_MODE', 'PROXY_URL',
] as const;
const active = ENV_OVERRIDES.filter(name => process.env[name] !== undefined && process.env[name] !== '');
if (active.length > 0) {
  console.log(`⚙️  Env var overrides active: ${active.join(', ')}`);
}

// Timeout summary — logs the effective per-searcher defaults so operators can trace any later timeout event back to a known baseline.
{
  console.log(`⏱️  Search timeouts — Newznab: per-indexer, default ${DEFAULT_INDEXER_TIMEOUT_SECONDS}s, max 45s`);
  const searchTimeoutRaw = process.env.SEARCH_TIMEOUT;
  if (searchTimeoutRaw && Number.isFinite(parseInt(searchTimeoutRaw, 10))) {
    const clamped = Math.max(1, Math.min(45, parseInt(searchTimeoutRaw, 10)));
    console.log(`⏱️  SEARCH_TIMEOUT=${clamped}s override active — forcing all indexer timeouts`);
  }
}
