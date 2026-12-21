/**
 * Health Check Types
 *
 * Shared type definitions for the health check system.
 */

export type HealthStatus =
  | 'verified'              // Video file confirmed available
  | 'verified_stored'       // Stored/uncompressed archive (fast to stream)
  | 'verified_archive'      // Compressed archive (confirmed available, needs decompression)
  | 'blocked'               // Missing segments or dead
  | 'error';                // Check failed (network error, provider failure, VPN change, etc.)

export interface HealthCheckResult {
  status: HealthStatus;
  message: string;
  playable: boolean;
  providersUsed?: string[];
  password?: string;
  containerType?: string;    // Video container (e.g. 'MKV', 'MP4') — from NZB subjects or archive file listing
  /** The check sampled the wanted episode's file of a pack of loose videos: its verdict holds for that episode
   *  only, so a blocked pack is remembered dead for that episode, not for the others. */
  episodeOnly?: boolean;
  /** Blocked for a fault of this indexer's NZB alone (a hole in it): only this Source is dead, and the Release's
   *  Source on another indexer is still tried. */
  sourceOnly?: boolean;
  /** The name of the video file the check picked inside the NZB (loose videos; none for an archive): Search Flow's
   *  extra proof reads it. */
  videoName?: string;
  /** The video's length in seconds, read from the file's first bytes before the segments are sampled; absent
   *  when they do not give it. An unknown length never counts against a Source. */
  videoLength?: number;
}

export interface NzbFile {
  subject: string;
  segments: Array<{ messageId: string; bytes: number; number: number }>;
  /** True when the raw NZB listed a positive segment number more than once in this file (deduplicated on parse). */
  hadDuplicateNumbers?: boolean;
}

/** Where the NZB's password was found: in the NZB's own metadata (a password meta, read as AltMount reads it:
 *  nzbParser.ts), or only in its URL
 *  (`{{…}}` or `password=`). AltMount reads the password from the NZB itself. */
export type PasswordSource = 'nzb' | 'url';

/** The NZB's password, and where it was found. */
export interface NzbPassword {
  value: string;
  from: PasswordSource;
}

export interface NzbParseResult {
  files: NzbFile[];
  password?: NzbPassword;
}

export interface HealthCheckOptions {
  archiveInspection: boolean;
  sampleCount: 3 | 7;
  /**
   * The episode selector the Source is played with (`BackendSource.episodePattern`): the video
   * file whose name it matches is the one sampled, as that is the file AltMount is asked to play.
   * Without it, or when no video file matches, the first video file is sampled.
   */
  episodePattern?: string;
  /** The release's name: with "sample" in it, a video named so can be the film. */
  releaseName?: string;
}
