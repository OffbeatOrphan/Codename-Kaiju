/**
 * Configuration Schema & File I/O
 *
 * Defines the ConfigData interface, manages loading/saving the config JSON,
 * and exports the shared configData state used by all other config modules.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { UsenetIndexer, UsenetProvider, SearchConfig, FilterConfig } from '../types.js';
import { DEFAULT_INDEXER_TIMEOUT_SECONDS } from '../types.js';
import type { EntryStyle } from './entryStyle.js';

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
  /**
   * The address a player last reached Codename: Kaiju's add-on at (the manifest, the stream lists, the plays), such as
   * "http://192.168.1.20:1337"; never localhost. The address warning compares it with the Install page's link.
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
  /** The one-time move to the Head start's whenToResolve has run (headStartMigration.ts). */
  headStartMigrated?: boolean;
}

// Load config from file or create default
function loadConfigFile(): ConfigData {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const data = fs.readFileSync(CONFIG_FILE, 'utf-8');
      return JSON.parse(data);
    }
  } catch (error) {
    console.error('Error loading config file:', error);
  }

  // Default config
  return {
    indexers: [],
  };
}

// Save config to file (atomic: write to .tmp, then rename). The .tmp name is per process: the unit test files run in
// parallel processes on one config file, and a shared name let one process rename another's .tmp away (ENOENT).
// The save keeps the owner of the file it replaces: otherwise a container run as root would leave
// config.json root-owned, and its user could no longer write it.
export function saveConfigFile(data: ConfigData): void {
  const tmpFile = `${CONFIG_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
    keepOwner(CONFIG_FILE, tmpFile);
    fs.renameSync(tmpFile, CONFIG_FILE);
  } catch (error) {
    try { fs.unlinkSync(tmpFile); } catch { /* best-effort cleanup */ }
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

/** Gives `tmpFile` the uid/gid of the file at `target`, when there is one and they differ. Never throws. */
function keepOwner(target: string, tmpFile: string): void {
  let old: fs.Stats, made: fs.Stats;
  try {
    old = fs.statSync(target);
    made = fs.statSync(tmpFile);
  } catch {
    return; // No file there yet: a new file stays as the process makes it.
  }
  if (old.uid === made.uid && old.gid === made.gid) return;
  try {
    fs.chownSync(tmpFile, old.uid, old.gid);
  } catch (error) {
    console.warn(`⚠️ Config saved, but could not keep its owner ${old.uid}:${old.gid}:`, (error as Error).message);
  }
}

/**
 * The shared mutable config state.
 * All modules import this and read/write it directly.
 */
export let configData: ConfigData = loadConfigFile();

// Initialize config (write default to disk if no config file exists yet)
if (!fs.existsSync(CONFIG_FILE)) {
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
  'HEALTH_CHECK_NNTP_HOST', 'HEALTH_CHECK_NNTP_PORT',
  'HEALTH_CHECK_NNTP_TLS', 'HEALTH_CHECK_NNTP_USER', 'HEALTH_CHECK_NNTP_PASS',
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
