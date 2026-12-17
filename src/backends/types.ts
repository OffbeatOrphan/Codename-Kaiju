/**
 * Backend slot.
 *
 * A Backend turns one chosen Source into a Stream Codename: Kaiju can serve. Every
 * caller (stream handling, the Play entry, dashboard status)
 * talks to the Backend through this interface and never calls a Backend's own
 * code directly. AltMount is Codename: Kaiju's only Backend.
 */

import type { StreamData } from '../play/types.js';
import type { BackendCapabilities } from './capabilities.js';

export type BackendId = 'altmount';

/** The id of the one Backend; ready entries are tagged with it. */
export const BACKEND_ID: BackendId = 'altmount';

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
  /** Proxy exit IP hash from search time, checked when grabbing the NZB. */
  searchExitIp?: string;
}

/** Under the Distributor's gate: returns the cleaned NZB and upload name tag for a grabbed NZB. */
export type GateUpload = (
  grabbed: string,
  about: { title: string; season?: number; episode?: number; episodePattern?: string },
) => { nzb: string; nameTag: string } | undefined;

export interface PrepareOptions {
  logPrefix?: string;
  /** How long to wait for the Backend job, in ms. 0 = no limit. */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Called as soon as the Backend accepts the Source, with its job id. */
  onJob?: (jobId: string) => void;
  /** Checked between steps; when it returns true, prepare stops with PrepareCancelledError. */
  isCancelled?: () => boolean;
  /** The Walk's: stops its other checks for an Unscramble retry; returns the function that starts them again. */
  stopChecks?: () => () => void;
  /** The hunt's: whether a Source whose video runs `length` seconds goes last (walk.ts). Asked when Unscramble has
   *  put a Scrambled RAR set in order and its length was read: true gives the Source back, nothing uploaded
   *  (GoesLastError). */
  goesLast?: (length: number) => boolean;
  /** The Walk's: aborts when the Walk ends. Cuts the grab and an Unscramble under way off, so their
   *  connections close at once; prepare then stops with PrepareCancelledError. */
  stop?: AbortSignal;
  /** Under the Distributor's gate: provides the cleaned NZB and upload tag right before upload. */
  gateUpload?: GateUpload;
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
}

/** Result of a reachability/config check, for the dashboard and "test connection". */
export interface BackendStatus {
  ok: boolean;
  /** HTTP status the route should answer with (200 when ok). */
  httpStatus: number;
  message: string;
  testPath?: string;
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
   * Prepare: hand the Source to the Backend and wait until its video is found.
   * Does not probe. Throws a Source failure (see isSourceFailure) when the
   * Source is bad, or another error when the Backend is unreachable/misconfigured.
   */
  prepare(source: BackendSource, opts?: PrepareOptions): Promise<PreparedVideo>;

  /** Probe: confirm the first byte is servable. Throws a Source failure for 404/410, 5xx and timeouts; a 400 or a refused/dropped connection is a plain error. */
  probe(video: PreparedVideo, opts?: ProbeOptions): Promise<void>;

  /** Cancel: best effort only. Never proof that the Backend's work stopped. */
  cancel(jobId: string, reason?: string): Promise<void>;

  /** Where to fetch a prepared video from, with the headers it needs. */
  mediaRequest(mediaPath: string): MediaRequest;

  /** Reachability/config check. `settings` are unsaved values from the UI form; defaults to the saved ones. */
  status(settings?: Record<string, unknown>): Promise<BackendStatus>;
}

/** A Scrambled RAR set whose length, read after Unscramble, is clearly too short: nothing was uploaded, and the
 *  hunt puts it last. Not a Source failure: it is never marked dead. */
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

/**
 * Build the error a Backend throws when the Source itself is bad (isSourceFailure
 * is true for it). Its flag is `isBadSource`; sourceMemory.ts also reads the flag's older name in saved dead marks.
 */
export function sourceFailure(message: string, isTimeout = false, isEpisodeSpecific = false): Error & { isBadSource: boolean; isTimeout: boolean; isEpisodeSpecific: boolean } {
  const err = new Error(message) as Error & { isBadSource: boolean; isTimeout: boolean; isEpisodeSpecific: boolean };
  err.isBadSource = true;
  err.isTimeout = isTimeout;
  err.isEpisodeSpecific = isEpisodeSpecific;
  return err;
}

/**
 * True when the error says the Source itself is bad (mark it dead), as opposed
 * to the Backend being unreachable or misconfigured (don't mark it dead).
 */
export function isSourceFailure(err: unknown): boolean {
  return (err as { isBadSource?: boolean } | null)?.isBadSource === true;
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
