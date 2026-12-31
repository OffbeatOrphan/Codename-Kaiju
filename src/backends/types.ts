/**
 * Backend slot.
 *
 * A Backend turns one chosen Source into a Stream Codename: Kaiju can serve. Every
 * caller (stream handling, the Play entry, dashboard status)
 * talks to the Backend through this interface and never calls a Backend's own
 * code directly. The Yamata Reactor (`kaiju`) is its only Backend. The slot stays, so that
 * another Backend can be put behind it and judged by Parity.
 */

import type { StreamData } from '../play/types.js';
import type { DistributorNotice } from '../distributor/types.js';
import type { BackendCapabilities } from './capabilities.js';

export type BackendId = 'kaiju';

/** Every Backend BACKEND_ID can name. */
const BACKEND_IDS: readonly BackendId[] = ['kaiju'];

/** The id of the default Backend: the Yamata Reactor. */
export const BACKEND_ID: BackendId = 'kaiju';

/** The active Backend id: honors BACKEND_ID env var when set to a known id, else defaults to BACKEND_ID. */
export function activeBackendId(): BackendId {
  const raw = process.env.BACKEND_ID?.trim();
  return BACKEND_IDS.find(id => id === raw) ?? BACKEND_ID;
}

/** An article (or, without `article`, a whole volume) left out of an NZB. */
export interface NzbHole {
  file: string;
  article?: number;
}

/** Priority lane for Yamata Reactor NNTP calls. */
export type ReactorLane = 'blocking' | 'readAhead' | 'background';

export type CacheClearScope = 'cache' | 'all';

export interface CacheClearResult {
  scope: CacheClearScope;
  freedBytes: number;
}

/** A prepared video: the Backend's media reference, its size and job id. */
export type PreparedVideo = StreamData;

/** One Source handed to the Backend. */
export interface BackendSource {
  nzbUrl: string;
  title: string;
  contentType?: string;
  /** Regex selecting the episode file (TV), if any. */
  episodePattern?: string;
  episodesInSeason?: number;
  isSeasonPack?: boolean;
  indexerName?: string;
  guid?: string;
  sizeBytes?: number;
  password?: string;
  nzbHoles?: NzbHole[];
}

/** Who waits for a prepare or a check. Every caller says it. */
export interface WhoWaits {
  lane: ReactorLane;
  /** Aborts when a viewer comes to wait for work that began for nobody: what is under way is raised, and what is asked
   *  for after it is a viewer's. */
  pressed?: AbortSignal;
}

export interface PrepareOptions extends WhoWaits {
  logPrefix?: string;
  /** How long to wait for the Backend job, in ms. 0 = no limit. */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Called as soon as the Backend accepts the Source, with its job id. */
  onJob?: (jobId: string) => void;
  /** Checked between steps; when it returns true, prepare stops with PrepareCancelledError. */
  isCancelled?: () => boolean;
  /** The hunt's: whether a Source whose video runs `length` seconds goes last (walk.ts). Asked once the Backend has
   *  read the length: true gives the Source back (GoesLastError). */
  goesLast?: (length: number) => boolean;
  /** The Walk's: aborts when the Walk ends. Cuts off the grab and the Backend's work under way;
   *  prepare then stops with PrepareCancelledError. */
  stop?: AbortSignal;
  /** Optional archive password hint passed to the Backend. */
  password?: string;
  /** Known NZB holes forwarded to the Yamata Reactor on prepare. */
  nzbHoles?: NzbHole[];
  /** Biome identifier (manifestKey) for per-Biome limits. */
  biome?: string;
}

/** What a Backend's own check read of a Source it found healthy. */
export interface CheckedSource {
  /** The video's name and its length in seconds, when they could be read. */
  name: string;
  durationSec?: number;
  /** The video lies in an archive. */
  inArchive: boolean;
  /** The check's numbers, for its step line. */
  numbers: Record<string, unknown>;
}

/** Options for probe. `title` and `source` only label the first-byte step line. */
export interface ProbeOptions {
  logPrefix?: string;
  title?: string;
  source?: string;
}

/** A fetchable media URL plus the request headers it needs (server side only). */
export interface MediaRequest {
  url: URL;
  headers: Record<string, string>;
  /** When set, media is served over this Unix domain socket at `url.pathname + url.search`. */
  socketPath?: string;
}

/** Result of a reachability/config check, for the dashboard and "test connection". */
export interface BackendStatus {
  ok: boolean;
  /** HTTP status the route should answer with (200 when ok). */
  httpStatus: number;
  message: string;
  testPath?: string;
}

/** How a Backend's own provider connections stand, and how many videos play. */
export interface BackendHealth {
  configured: boolean;
  open: number;
  busy: number;
  plan: number;
  /** On how many of the plan's connections the check of every piece before a press asks. */
  playback: number;
  playing: number;
  loginError: string;
}

export interface Backend {
  readonly id: BackendId;
  readonly label: string;
  /** What this Backend supports beyond prepare/probe/stream (the Play entry). */
  readonly capabilities: BackendCapabilities;

  /** Already prepared: existing prepared media for this Source, or null. Never prepares. */
  findPrepared(source: BackendSource, opts?: { logPrefix?: string; quiet?: boolean }): Promise<PreparedVideo | null>;

  /** Cheap check that a remembered prepared video still exists on the Backend. */
  stillPrepared(mediaPath: string): Promise<boolean>;

  /**
   * The Play-time check, made by the Backend itself on its own connections. A healthy Source's prepare then finds the
   * work done. Throws as prepare does; `stop` ends it.
   */
  check?(source: BackendSource, opts: WhoWaits & { stop?: AbortSignal; logPrefix?: string }): Promise<CheckedSource>;

  /**
   * Prepare: hand the Source to the Backend and wait until its video is found.
   * Does not probe. Throws a Source failure (see isSourceFailure) when the
   * Source is bad, or another error when the Backend is unreachable/misconfigured.
   */
  prepare(source: BackendSource, opts: PrepareOptions): Promise<PreparedVideo>;

  /** Probe: confirm the first byte is servable. Throws a Source failure for 404/410, 5xx and timeouts; a 400 or a refused/dropped connection is a plain error. */
  probe(video: PreparedVideo, opts?: ProbeOptions): Promise<void>;

  /** Cancel: best effort only. Never proof that the Backend's work stopped. */
  cancel(jobId: string, reason?: string): Promise<void>;

  /** Where to fetch a prepared video from, with the headers it needs. */
  mediaRequest(mediaPath: string): MediaRequest;

  /** Reachability/config check. `settings` are unsaved values from the UI form; defaults to the saved ones. */
  status(settings?: Record<string, unknown>): Promise<BackendStatus>;

  /** Start a managed local Backend process (Yamata Reactor). Optional. */
  start?(): void;

  /** Stop a managed local Backend process (Yamata Reactor). Optional. */
  stop?(): Promise<void>;

  /** Push current provider & tuning configuration to the Backend. Resolves to '' on success or an error message. */
  configure?(): Promise<string>;

  /** Wipe cached video bytes (`cache`) or both cache and prepared catalog (`all`). Optional. */
  clearCache?(scope: CacheClearScope): Promise<CacheClearResult>;

  /** The bytes of cached video on disk now, for a Backend with a `clearCache`. Optional. */
  cacheBytes?(): Promise<number>;

  /** Test a Usenet provider login through the Backend's shared pool. Optional. */
  loginTest?(provider: {
    host: string;
    port: number;
    useTLS: boolean;
    username: string;
    password: string;
    verifyTlsCertificates?: boolean;
  }): Promise<{ ok: boolean; message: string; code?: number }>;

  /** Hear each hole the Backend finds ahead of a video that plays (`copy` is its mediaPath). Returns the listener's end. Optional. */
  onNotice?(listener: (n: DistributorNotice) => void): () => void;

  /** This video would play: have every piece of it checked, behind everything else. Returns the check's end; a big hole
   *  found until then marks the video dead only at that end. Optional. */
  checkEveryPiece?(videoPath: string, release: { title: string; indexer?: string }): () => void;

  /** Provider pool health snapshot for Status connections. Optional. */
  reactorHealth?(): Promise<BackendHealth | null>;
}

/** A Source whose video, its length read by the Backend, is clearly too short: the hunt puts it last. Not a Source failure: it is never marked dead. */
export class GoesLastError extends Error {
  constructor(readonly length: number) {
    super(`its video runs ${(length / 60).toFixed(1)} min: goes last`);
    this.name = 'GoesLastError';
  }
}

/** Prepare stopped because the caller cancelled it (not a Source failure). */
export class PrepareCancelledError extends Error {
  constructor() {
    super('Prepare cancelled');
    this.name = 'PrepareCancelledError';
  }
}

/** The Backend reached a concurrency limit (503 busy): retryable, never a bad Source. */
export class ReactorBusyError extends Error {
  readonly isBadSource = false;
  readonly status = 503;
  readonly reason = 'busy';
  constructor(message = 'Yamata Reactor is busy') {
    super(message);
    this.name = 'ReactorBusyError';
  }
}

export interface SourceFailureExtra {
  sourceOnly?: boolean;
  reason?: string;
  hole?: NzbHole;
}

export type SourceFailureError = Error & {
  isBadSource: boolean;
  isTimeout: boolean;
  isEpisodeSpecific: boolean;
  sourceOnly?: boolean;
  reason?: string;
  hole?: NzbHole;
};

/**
 * Build the error a Backend throws when the Source itself is bad (isSourceFailure
 * is true for it). Its flag is `isBadSource`; sourceMemory.ts also reads the flag's older name in saved dead marks.
 */
export function sourceFailure(
  message: string,
  isTimeout = false,
  isEpisodeSpecific = false,
  extra?: SourceFailureExtra,
): SourceFailureError {
  const err = new Error(message) as SourceFailureError;
  err.isBadSource = true;
  err.isTimeout = isTimeout;
  err.isEpisodeSpecific = isEpisodeSpecific;
  if (extra?.sourceOnly) err.sourceOnly = true;
  if (extra?.reason) err.reason = extra.reason;
  if (extra?.hole) err.hole = extra.hole;
  return err;
}

/**
 * True when the error says the Source itself is bad (mark it dead), as opposed
 * to the Backend being unreachable or misconfigured (don't mark it dead).
 */
export function isSourceFailure(err: unknown): boolean {
  return (err as { isBadSource?: boolean } | null)?.isBadSource === true;
}

/** True when the Backend no longer knows a video it once prepared: nothing is wrong with the Source, prepare it again. */
export function isForgottenVideo(err: unknown): boolean {
  return (err as { reason?: string } | null)?.reason === 'unknown_file';
}

/** True when a bad-Source error applies only to this indexer's copy (e.g. an NZB hole). */
export function isSourceOnlyFailure(err: unknown): boolean {
  return (err as { sourceOnly?: boolean } | null)?.sourceOnly === true;
}

/**
 * Season and episode numbers behind a Source's episode selection. The stream
 * route builds `episodePattern` from them (buildEpisodePattern, optionally
 * wrapped with a date alternative); read them back the way the stream
 * route's file picker always has: first S<digits>, first E<digits> (the chain-aware
 * pattern's `E\d+` has no digits, so it is skipped).
 */
export function seasonEpisodeOf(episodePattern?: string): { season: number; episode: number } | null {
  if (!episodePattern) return null;
  const s = /S(\d+)/i.exec(episodePattern)?.[1];
  const e = /E(\d+)/i.exec(episodePattern)?.[1];
  return s && e ? { season: parseInt(s, 10), episode: parseInt(e, 10) } : null;
}
