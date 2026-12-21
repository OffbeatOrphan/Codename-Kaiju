/** 
* Stremio Addon Stream Response Types
* Defines the structure of streams and metadata returned by the addon
* Matches:
*     Stremio Addon Spec:
*       Main SDK: https://github.com/Stremio/stremio-addon-sdk
*       API Documentation: https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/README.md
*       Stream Response Format: The SDK defines the Stream interface we're using
*       Manifest Spec: Defines addon capabilities (resources, types, catalogs)
*
*      Newznab API Format:
*       API Specification: https://github.com/nZEDb/nZEDb/blob/develop/docs/newznab_api_specification.txt
*       Key points:
*           Returns RSS 2.0 XML with <newznab:attr> extensions
*           Supports searches by IMDB ID, season/episode
*           Returns NZB download links in <link> or <enclosure> tags
*           Standard categories: 2000 = Movies, 5000 = TV
* 
*      Stream matches Stremio's expected format
*      NZBSearchResult matches what Newznab returns in RSS XML
*/

import type { EntryStyle } from './config/entryStyle.js';

// Stremio Stream - what we return to Stremio
export interface Stream {
  name?: string;           // Addon name shown in stream list
  title?: string;          // Stream description (quality, size, etc)
  url?: string;            // Direct video URL (we won't use this)
  externalUrl?: string;    // NZB download link (what we'll use!)
  infoHash?: string;       // For torrents (not needed for us)
  behaviorHints?: {
    notWebReady?: boolean; // True = can't play in browser
    bingeGroup?: string;   // Groups streams for Stremio auto-play/binge watching
  };
}


// Usenet Indexer Configuration
export interface UsenetIndexer {
  name: string;      // Display name (e.g., "My Indexer")
  url: string;       // Newznab API URL
  apiKey: string;    // Your API key
  enabled: boolean;  // Can turn indexers on/off
  website?: string;  // Website URL for getting API key
  caps?: IndexerCaps;  // Discovered capabilities from ?t=caps: the IDs Kaiju Search asks it by
  pagination?: boolean; // Enable paginated search (default false)
  maxPages?: number;    // Max extra pages to fetch when pagination enabled (1-10, default 3)
  timeoutEnabled?: boolean; // Enable request timeout (default true)
  timeout?: number;         // Request timeout in seconds, 0.5s steps (1-120, default 8)
  /** A backup indexer: Kaiju Search asks it for a title only when the others found no sure Source the
   *  list keeps. Off when absent. */
  backup?: boolean;
}

// Discovered indexer capabilities from Newznab ?t=caps endpoint
export interface IndexerCaps {
  version?: number;              // CAPS_VERSION once read by the reader that tells unknown from not available (capsMigration.ts)
  movieSearchParams?: string[];  // e.g. ['q', 'imdbid', 'tmdbid']; [] when not available; undefined when unknown
  tvSearchParams?: string[];     // e.g. ['q', 'tvdbid', 'imdbid', 'season', 'ep']; the same
}

// Default timeout for indexer search requests (seconds). 15s balances
// responsiveness on fast networks with headroom for slower indexers;
// users can raise the per-indexer value (max 45s).
export const DEFAULT_INDEXER_TIMEOUT_SECONDS = 15;

/** The AltMount category new imports go under when none is set: the one home of the default. */
export const DEFAULT_ALTMOUNT_CATEGORY = 'codename-kaiju';

// Raw result origin discriminator.
export type ResultOrigin = 'indexer';

// Shape used by dedup, sort, score, and stream-builder. The indexer searchers
// return loosely-typed objects today; this interface documents the contract.
export interface RawResult {
  origin: ResultOrigin;
  title: string;
  link: string;          // dedup key — see src/addon/dedup.ts
  nzbUrl: string;        // same as link
  size: number;
  indexerName: string;
  pubDate?: string;
  quality?: string;
  codec?: string;
  source?: string;
  audioTag?: string;
  visualTag?: string;
  edition?: string;
  releaseGroup?: string;
  language?: string;
  isSeasonPack?: boolean;
  duration?: string;
}

// The title lookups' keys. The search switches that sat beside them are fixed (config/searchSwitches.ts).
export interface SearchConfig {
  tmdbApiKey?: string;
  tvdbApiKey?: string;
  /** The PIN of a TVDB subscriber ("user-supported") key, sent with the login when set. */
  tvdbPin?: string;
}

// Our app configuration
export interface Config {
  /** The dev switch: diagnostic lines and fields, for development only; off in a release. */
  devDiagnostics: boolean;
  /** Field Notes: titles, release names and usernames are written to the log too (src/utils/appLog.ts). */
  detailedLog: boolean;
  indexers: UsenetIndexer[];
  proxyMode?: 'disabled' | 'http';  // Proxy mode for indexer requests
  proxyUrl?: string;           // HTTP proxy URL (e.g. http://localhost:8888)
  proxyIndexers?: Record<string, boolean>;  // Per-indexer proxy toggle
  searchConfig?: SearchConfig; // The title lookups' keys
  filters?: FilterConfig;       // Sorting and filtering options (default/fallback)
  healthChecks?: HealthCheckConfig; // Health check settings for NZB verification
  play?: PlayConfig; // How Codename: Kaiju plays: the Play entry, the Ambush, walking on
  entryStyle?: EntryStyle;     // How each stream list entry reads (absent: Detailed)
  altmountUrl?: string;
  altmountApiKey?: string;
  altmountCategory: string;                   // Accessor default DEFAULT_ALTMOUNT_CATEGORY
  altmountPrepareTimeout: number;             // Seconds, accessor default 300; env only (ALTMOUNT_PREPARE_TIMEOUT), a tuning number
  searchTimeoutOverride?: number; // SEARCH_TIMEOUT env var override (seconds, 1-120)
}

// Sorting and filtering configuration
// The Results settings: one set for movies and TV, kept under these old names (src/config/resultsSettings.ts).
export interface FilterConfig {
  sortOrder: string[];                       // What to prefer, in order: 'quality' (resolution), 'videoTag' (source), 'size', 'visualTag' (HDR), 'audioTag' (audio)
  enabledPriorities?: {
    resolution?: Record<string, boolean>;    // A resolution set to false is hidden
  };
  maxStreamsPerResolution?: number;          // Entries per resolution (undefined = no limit)
}

// Usenet provider for health checking
export interface UsenetProvider {
  id: string;                    // UUID for stable identity
  name: string;                  // Display name (e.g., "Eweka", "UsenetExpress")
  host: string;                  // Usenet provider hostname
  port: number;                  // Usenet provider port (typically 119 or 563)
  useTLS: boolean;               // Use SSL/TLS for secure connection
  username: string;              // Usenet account username
  password: string;              // Usenet account password
  enabled: boolean;              // Can turn providers on/off
  type: 'pool' | 'backup';      // Pool = primary, Backup = fallback for missing articles
  connections?: number;          // Connections the account allows; the built-in AltMount gets them
}

// Health check configuration for verifying NZB availability. The check runs when a
// Source is played (Play-time check); the list-time Smart and Fixed settings were deleted.
export interface HealthCheckConfig {
  providers: UsenetProvider[];   // Usenet providers for article checking
  maxTotalConnections: number;   // Total Usenet connections health checks may hold at once, all checks and providers combined
  verifyTlsCertificates: boolean; // Reject NNTP servers with invalid TLS certificates (default on)
}

/** How the Play entry, the Ambush and walking on play (always on). Only `whenToResolve`, `healthCheckIndexers`
 *  and `oddNamesLookedUp` are saved settings; the rest is env only, for tuning. */
export interface PlayConfig {
  whenToResolve: 'on-results' | 'on-tile-selection';   // When the Play entry's Walk begins — on the list request (the Ambush, the default) or on a press of the Play entry
  candidateCount: number;              // Sources the Play-time check checks at once, top down (1-10, default 3; env only)
  waitTimes: { movies: number; tv: number; seasonPack: number };  // Backend prepare wait times (0-90s, 0 = wait forever; env only)
  healthCheckIndexers?: Record<string, boolean>;
  /** When an odd name is looked up (the name lookup): before the list goes out, the list waiting for the answers
   *  (the default), or when the Hunt is about to grab the Source, the list going out at once. */
  oddNamesLookedUp: 'before-list' | 'at-play';
}

// Device manifest — each represents a Stremio installation: a Device profile, its install key (`id`) and name.
// The first of a user's manifests is the default profile, whose Results settings are config.json's `filters`;
// every other one keeps its own here (src/config/deviceProfiles.ts).
export interface Manifest {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
  /** A Device profile's own three Results settings (not the default profile's). */
  filters?: FilterConfig;
  /** The address this profile's player last reached the add-on at, such as "http://192.168.1.20:1337" (the address warning). */
  playerAddress?: string;
  /** A Device profile's free-text note; absent when none. */
  note?: string;
  /** Install keys this profile had before its link was replaced: they answer nothing, and stay out of the log. */
  formerKeys?: string[];
}

// User account for authentication
export interface User {
  id: string;
  username: string;
  passwordHash: string;
  manifestKey?: string;   // Legacy — kept for rollback compatibility
  manifests: Manifest[];
  createdAt: string;
  /** When the password last changed, in whole seconds (a JWT's `iat`): tokens issued before it no longer work. */
  passwordChangedAt?: number;
  /** Counts login changes; a token carries the count it was issued at and stops working when it moves on. */
  loginVersion?: number;
  /** The recovery key's bcrypt hash: shown once when a login is made, it resets a forgotten login. */
  recoveryKeyHash?: string;
}

// Persisted users data file structure
export interface UsersData {
  jwtSecret: string;
  users: User[];
  /** Read only by older Versions, for which false is "no sign-in": always written true with a login, so that going back keeps it. */
  signIn?: boolean;
  /** The one-time move to Device profiles has run: each user's first manifest named King of the Kaiju. */
  deviceProfiles?: true;
}

// Raw search result from Newznab API
export interface NZBSearchResult {
  title: string;        // Release name
  link: string;         // NZB download URL
  size: number;         // Size in bytes
  pubDate: string;      // When it was posted
  category: string;     // Movie/TV category
  isSeasonPack?: boolean;           // True if this is a full-season download
  estimatedEpisodeSize?: number;    // Estimated per-episode size (size / episodes of the pack, or of a file of several)
  attributes: {         // Extra metadata
    size?: string;
    grabs?: string;     // How many times downloaded
    files?: string;     // Number of files
  };
  duration?: number;                   // Duration in seconds, when a searcher gives one (none does today)
  searchExitIp?: string;               // Proxy exit IP at search time. Used by verifyProxyCircuit to detect search/grab IP mismatch. In-memory only, never persisted.
}