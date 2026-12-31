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

/** The Yamata Reactor's numbers, those that were set (the others have the defaults of distributorSettings.ts). Tuned on the Playback page. */
export interface DistributorSettings {
  piece_inflight?: number;
  stat_inflight?: number;
  check_ahead_inflight?: number;
  gate_threshold?: number;
  slow_copy_sec?: number;
  gate_wait_sec?: number;
  retry_late_sec?: number;
  silent_provider_sec?: number;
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
  /** The Survey (Indexers page), off by default: lists only, with as few searches as possible; nothing plays or downloads. */
  survey?: boolean;
  indexers: UsenetIndexer[];
  /** The Yamata Reactor's numbers. */
  distributor?: { settings?: DistributorSettings };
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
  searchConfig?: SearchConfig;
  entryStyle?: EntryStyle;
  filters?: FilterConfig;
  healthChecks?: {
    providers: UsenetProvider[];
    verifyTlsCertificates?: boolean;
  };
  play?: {
    whenToResolve?: 'on-results' | 'on-tile-selection';
    /** When odd names are looked up: before the list goes out (the default) or when a Source is about to play. */
    oddNamesLookedUp?: 'before-list' | 'at-play';
    /** A clicked entry that fails: Pulse Hunt takes over (the default), or nothing else plays. */
    clickedFails?: 'pulse-hunt' | 'stop';
    /** The seconds a clicked entry is waited for alone before Pulse Hunt's next Source is prepared beside it (0: always alone). */
    slowClickSeconds?: number;
  };
}

/** A config.json that is there but can't be read is no new copy, as users.json isn't (src/auth/auth.ts): nothing is written
 *  over it, a copy of it is kept beside it, and the settings and links stay closed. */
const CONFIG_UNREADABLE = 'Codename: Kaiju can\'t read its settings file, config/config.json, so its settings and install links stay closed. It has left it as it is: mend or restore the file, then restart Codename: Kaiju.';
let unreadable: string | null = null;
/** Why the settings are closed, in words for the page, or null when config.json was read. */
export const configUnreadable = (): string | null => unreadable;

/** Normalize a saved indexer entry's name to text so every reader receives a string. */
function indexerNameOf(name: unknown): string {
  if (typeof name === 'string') return name;
  if (typeof name === 'number' || typeof name === 'boolean') return String(name);
  return '(unknown)';
}

/** Drops retired `rateLimits.searchesOnly` so it never writes back to config.json on save. */
function withoutLegacySearchesOnly(entry: UsenetIndexer): UsenetIndexer {
  const raw = entry.rateLimits as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'searchesOnly')) return entry;
  const { searchesOnly: _dropped, ...rest } = raw;
  void _dropped;
  if (Object.keys(rest).length === 0) {
    const { rateLimits: _rl, ...withoutLimits } = entry;
    void _rl;
    return withoutLimits;
  }
  return { ...entry, rateLimits: rest };
}

/** The file's settings, or why they are none. */
function parseConfig(bytes: Buffer): ConfigData | string {
  const json = wholeJson(bytes);
  if ('wrong' in json) return json.wrong;
  const read = json.value;
  if (!read || typeof read !== 'object' || Array.isArray(read)) return 'it is not a settings file';
  const { indexers } = read as Partial<ConfigData>;
  if (indexers !== undefined && indexers !== null && !Array.isArray(indexers)) return 'its indexers are not a list';
  const normalized = (indexers ?? [])
    .filter((entry): entry is UsenetIndexer => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
    .map(entry => withoutLegacySearchesOnly(typeof entry.name === 'string' ? entry : { ...entry, name: indexerNameOf(entry.name) }));
  return { ...read, indexers: normalized };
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
    const cleaned = Array.isArray(data.indexers) ? { ...data, indexers: data.indexers.map(withoutLegacySearchesOnly) } : data;
    replaceFile(CONFIG_FILE, JSON.stringify(cleaned, null, 2), 0o600);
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
] as const;
const active = ENV_OVERRIDES.filter(name => process.env[name] !== undefined && process.env[name] !== '');
if (active.length > 0) {
  console.log(`⚙️  Env var overrides active: ${active.join(', ')}`);
}

// Timeout summary — logs the effective per-searcher defaults so operators can trace any later timeout event back to a known baseline.
{
  console.log(`⏱️  Search timeouts — Newznab: default ${DEFAULT_INDEXER_TIMEOUT_SECONDS}s (override with SEARCH_TIMEOUT, 1-45s)`);
  const searchTimeoutRaw = process.env.SEARCH_TIMEOUT;
  if (searchTimeoutRaw && Number.isFinite(parseInt(searchTimeoutRaw, 10))) {
    const clamped = Math.max(1, Math.min(45, parseInt(searchTimeoutRaw, 10)));
    console.log(`⏱️  SEARCH_TIMEOUT=${clamped}s override active — forcing all indexer timeouts`);
  }
}
