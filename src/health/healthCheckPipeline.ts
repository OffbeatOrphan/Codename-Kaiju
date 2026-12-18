/**
 * Health Check Pipeline
 *
 * Main orchestration for NZB health checks. Downloads and parses the NZB,
 * classifies files, inspects archive headers, samples segments, and verifies
 * article availability across providers.
 *
 * It passes only what AltMount streams (`altmountPassRule.ts`):
 * plain video, stored RAR5, a stored RAR4 set properly named and stored 7z.
 * Everything else is blocked before a segment is sampled.
 *
 * First, before it asks Usenet anything, it blocks a Source whose NZB leaves out an article of a file the video needs,
 * or whole volumes of its RAR set (`nzbHoles.ts`), for this indexer's Source only.
 *
 * Before it samples, it reads the video's length from the file's first bytes (`videoLength`): a plain video's
 * first article (one read more), or the archive header it read anyway (a stored RAR or 7z whose video comes first).
 * Unknown when they do not give it; an unknown length never counts against a Source.
 */

import * as net from 'net';
import * as tls from 'tls';
import { ArticleAnswerError, downloadArchiveHeader, inspectArchive, download7zEndMetadata, isDiscImageName } from '../archive/index.js';
import type { UsenetProvider } from '../types.js';
import type { HealthCheckResult, HealthCheckOptions } from './types.js';
import { downloadAndParseNzb, CircuitChangedError } from './nzbParser.js';
import { extractFilename, isWantedVideo, videoFilesOf, isCompressedArchive, containerTypeOf, videosInArchive, postedBytes } from './fileClassifier.js';
import { findFirstArchivePart, selectMultiPartSamples, collectAllArchiveSegments, listsWholeRelease } from './archiveGrouper.js';
import { holeInArchive, holeInVideo } from './nzbHoles.js';
import { NntpConnectionPool, closeGracefully, connectToUsenet } from './nntpConnection.js';
import { videoLengthOf, videoLengthInArchive } from './videoLength.js';
import { noteFirstArticle } from '../archive/unscramble.js';
import { checkArticlesMultiProvider } from './articleChecker.js';
import { whyAltMountCannotStream, whyAltMountCannotFindEpisode, altMountEpisodeNames, whyReleaseLacksEpisode, archiveVideoNames } from './altmountPassRule.js';
import { seasonEpisodeOf } from '../backends/altmount.js';
import { named } from '../utils/appLog.js';

/**
 * The index of the video file the episode selector picks: in a season pack of loose
 * videos, the episode AltMount will play rather than whichever comes first in
 * NZB order. Matched on the file name AltMount gets (`names`), case-insensitive; -1 with no selector or no match.
 */
function wantedVideoIndex(names: string[], episodePattern?: string): number {
  if (!episodePattern) return -1;
  const pattern = new RegExp(episodePattern, 'i');
  return names.findIndex(n => pattern.test(n));
}

/**
 * Perform health check on an NZB using multiple providers.
 * `searchExitIp` is the proxy exit IP that was live when the candidate's search
 * ran; passed to the NZB downloader so circuit verification compares against
 * the original search's IP rather than a (possibly newer) global baseline.
 * `onCircuitAbort` is invoked once when the proxy circuit aborts so the
 * surrounding batch can stop scheduling further NZBs against the same
 * (still-broken) proxy state.
 */
export async function performHealthCheck(
  nzbUrl: string,
  providers: UsenetProvider[],
  userAgent: string,
  options: HealthCheckOptions = { archiveInspection: true, sampleCount: 3 },
  pool?: NntpConnectionPool,
  indexerName?: string,
  searchExitIp?: string,
  onCircuitAbort?: () => void
): Promise<HealthCheckResult> {
  // The video file the check picked, named on every answer (Search Flow's extra proof reads it), and its length once read.
  const seen: Seen = {};
  const result = await checkNzb(nzbUrl, providers, userAgent, options, seen, pool, indexerName, searchExitIp, onCircuitAbort);
  return {
    ...result,
    ...(seen.videoName ? { videoName: seen.videoName } : {}),
    ...(seen.videoLength !== undefined ? { videoLength: seen.videoLength } : {}),
  };
}

/** What the check saw on its way, named on its answer: the video file it picked and the video's length. */
interface Seen { videoName?: string; videoLength?: number }

/** The providers in the order the check reads an article from them: the pool ones first, then the backups. */
function readOrder(providers: UsenetProvider[]): UsenetProvider[] {
  return [...providers.filter(p => p.enabled && p.type === 'pool'), ...providers.filter(p => p.enabled && p.type !== 'pool')];
}

/** The most a plain video's length read may take before the check goes on without it: the slowest read measured
 *  with three Sources checked at once, 3.0 s (the middle one 0.14 s). A read cut off closes its connection politely,
 *  its slot under the cap kept until the server has seen it go. */
export const LENGTH_READ_MOST_MS = 3000;

/**
 * A plain video's length from its first article: each provider in turn until one sends it, within LENGTH_READ_MOST_MS.
 * Undefined when none does in time or its bytes do not give it (the samples still say whether the article is there).
 */
async function readPlainVideoLength(messageId: string, providers: UsenetProvider[], pool?: NntpConnectionPool): Promise<number | undefined> {
  let socket: net.Socket | tls.TLSSocket | undefined;
  let cutOff = false;
  const read = async (): Promise<number | undefined> => {
    for (const provider of readOrder(providers)) {
      if (cutOff) return undefined;
      const server = { host: provider.host, port: provider.port, useTLS: provider.useTLS, username: provider.username, password: provider.password };
      try {
        // The pool's connection, or without a pool one of its own, closed after the read.
        const got = pool ? await pool.acquire(provider) : await connectToUsenet(server);
        // Cut off while it waited for a connection under the cap: the connection goes back unused.
        if (cutOff) { if (pool) pool.release(provider, got); else closeGracefully(got); return undefined; }
        socket = got;
        const data = await downloadArchiveHeader([messageId], server, undefined, socket);
        // Given back only after a clean read: a failed one may leave partial data on the connection.
        if (pool) pool.release(provider, socket); else closeGracefully(socket);
        socket = undefined;
        return videoLengthOf(data);
      } catch {
        if (socket) { try { socket.destroy(); } catch {} socket = undefined; }
      }
    }
    return undefined;
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      cutOff = true;
      const under = socket;
      socket = undefined;
      if (under) closeGracefully(under);
      resolve(undefined);
    }, LENGTH_READ_MOST_MS);
  });
  try {
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkNzb(
  nzbUrl: string,
  providers: UsenetProvider[],
  userAgent: string,
  options: HealthCheckOptions,
  seen: Seen,
  pool?: NntpConnectionPool,
  indexerName?: string,
  searchExitIp?: string,
  onCircuitAbort?: () => void
): Promise<HealthCheckResult> {
  // Create a short label for log lines so parallel checks can be distinguished
  // Updated after NZB parsing to use the actual content base name
  let nzbLabel = (() => {
    try {
      const url = new URL(nzbUrl);
      const path = url.pathname.split('/').filter(Boolean).pop() || url.hostname;
      return path.replace(/\.nzb$/i, '').substring(0, 30);
    } catch { return nzbUrl.substring(0, 30); }
  })();
  const log = (msg: string) => console.log(`  [${named(nzbLabel)}] ${msg}`);
  const warn = (msg: string) => console.warn(`  [${named(nzbLabel)}] ${msg}`);

  try {
    // Download and parse NZB
    const { files, password: nzbPassword } = await downloadAndParseNzb(nzbUrl, userAgent, indexerName, searchExitIp);
    const password = nzbPassword?.value;

    if (files.length === 0) {
      return {
        status: 'blocked',
        message: 'No files in NZB',
        playable: false,
        password
      };
    }

    // Update label to use actual content name from NZB (more readable than URL hash)
    if (files.length > 0) {
      const firstName = extractFilename(files[0].subject);
      // Strip part numbers and extensions to get a clean base name
      const baseName = firstName.replace(/\.(7z|rar|zip|par2|nfo|sfv|nzb)(\.\d+)?$/i, '')
        .replace(/\.part\d+$/i, '').replace(/\.r\d+$/i, '').replace(/\.\d{3}$/i, '');
      if (baseName.length >= 5) {
        nzbLabel = baseName.substring(0, 25);
      }
    }

    // Check if there are video files
    const videoFiles = videoFilesOf(files, options.releaseName);
    const archiveFiles = files.filter(f => isCompressedArchive(f.subject));
    const release = { name: options.releaseName, bytes: postedBytes(archiveFiles) };

    // Extract container type from the first video file subject
    let containerType: string | undefined;
    if (videoFiles.length > 0) {
      containerType = containerTypeOf(extractFilename(videoFiles[0].subject));
    }

    log(`${files.length} files (${videoFiles.length} video, ${archiveFiles.length} archive)${containerType ? ` [${containerType}]` : ''}`);

    // Determine which file to check
    // For archives, find the first part (.7z.001, .part001.rar, .rar, etc.)
    // since only the first part has the archive header/signature
    let fileToCheck = null;
    let fileType = '';
    // A pack of loose videos checked on the wanted episode's file: a verdict for that episode only.
    let episodeOnly = false;
    // An article or a RAR volume this indexer's NZB leaves out of what the video needs, and whether only the asked episode needs it.
    let hole: ReturnType<typeof holeInArchive>;

    if (videoFiles.length > 0) {
      // The pack is judged by the names AltMount gets: a pack naming the asked episode only as S0407 (no E) goes up
      // renamed S04E07 (`renameEpisodeFiles`). One AltMount v0.4.0 still can't find the episode in is
      // blocked for that episode before a segment is sampled (the backup): AltMount would serve nothing.
      const asked = seasonEpisodeOf(options.episodePattern);
      const original = videoFiles.map(f => extractFilename(f.subject));
      const names = asked ? altMountEpisodeNames(original, asked.season, asked.episode) : original;
      // Nor a pack whose files name other episodes of the season and not the asked one.
      const notFound = asked && (whyAltMountCannotFindEpisode(names, asked.season, asked.episode) ?? whyReleaseLacksEpisode(names, asked.season, asked.episode)?.reason);
      if (notFound) {
        log(`→ Blocked: ${named(notFound)}`);
        return { status: 'blocked', message: notFound, playable: false, password, containerType, episodeOnly: true };
      }
      const wanted = wantedVideoIndex(names, options.episodePattern);
      episodeOnly = wanted >= 0 && videoFiles.length > 1;
      fileToCheck = videoFiles[wanted >= 0 ? wanted : 0];
      fileType = 'video';
      seen.videoName = names[wanted >= 0 ? wanted : 0];
      hole = holeInVideo(videoFiles, names, files, options.episodePattern);
    } else if (archiveFiles.length > 0) {
      fileToCheck = findFirstArchivePart(archiveFiles) || archiveFiles[0];
      fileType = 'archive';
      hole = holeInArchive(archiveFiles, files, options.episodePattern);
    } else {
      // No file named as video or archive: blocked, a disc image with its own message.
      const largest = files.reduce((a, b) => {
        const aSize = a.segments.reduce((s, seg) => s + seg.bytes, 0);
        const bSize = b.segments.reduce((s, seg) => s + seg.bytes, 0);
        return aSize > bSize ? a : b;
      });
      // A bare disc image is not playable on the Backends; do not sample it.
      if (isDiscImageName(extractFilename(largest.subject))) {
        log(`→ Blocked: disc image (${named(extractFilename(largest.subject))})`);
        return {
          status: 'blocked',
          message: 'Disc image',
          playable: false,
          password,
        };
      }
      log(`→ Blocked: no video or archive file named (largest: ${named(extractFilename(largest.subject))})`);
      return {
        status: 'blocked',
        message: 'No video or archive file named',
        playable: false,
        password,
      };
    }

    if (hole) {
      const message = hole.article === undefined
        ? `The NZB leaves out whole volumes of its RAR set, the lowest ${hole.file}`
        : `The NZB leaves out article ${hole.article} of ${hole.file}`;
      log(`→ Blocked: ${message}`);
      return { status: 'blocked', message, playable: false, password, containerType, sourceOnly: true, ...(hole.episodeOnly ? { episodeOnly: true } : {}) };
    }

    log(`Checking ${fileType}: ${named(extractFilename(fileToCheck.subject))}`);

    // For archives, inspect the header to determine compression and contents
    // Try each enabled provider until one succeeds (pool providers first, then backups)
    // Always on for an archive, whatever options.archiveInspection says: the pass rule needs it
    let archiveInfo = null;
    // The bytes the header was read from: the checked part's first article and the next ones (Unscramble reuses them).
    let inspectedHeader: Buffer | undefined;
    if (fileType === 'archive' && fileToCheck.segments.length > 0) {
      const inspectionProviders = readOrder(providers);
      // A provider that could not say whether it has the header's articles: no login, a dropped connection, any answer but 430.
      let unanswered = false;

      for (const inspectionProvider of inspectionProviders) {
        let answered = false;
        try {
          log('🔍 Inspecting archive header...');
          const messageIds = fileToCheck.segments.slice(0, 3).map(s => s.messageId);
          // Use pool-acquired socket for archive inspection if pool available
          let inspectionSocket: net.Socket | tls.TLSSocket | undefined;
          if (pool) {
            inspectionSocket = await pool.acquire(inspectionProvider);
          }
          let headerData: Buffer;
          try {
            headerData = await downloadArchiveHeader(messageIds, {
              host: inspectionProvider.host,
              port: inspectionProvider.port,
              useTLS: inspectionProvider.useTLS,
              username: inspectionProvider.username,
              password: inspectionProvider.password
            }, undefined, inspectionSocket);
            // Only release back to pool on success — socket state is clean
            if (inspectionSocket && pool) {
              pool.release(inspectionProvider, inspectionSocket);
              inspectionSocket = undefined;
            }
          } catch (err) {
            // On error, destroy the socket — it may have partial/buffered data
            if (inspectionSocket) {
              try { inspectionSocket.destroy(); } catch {}
              inspectionSocket = undefined;
            }
            throw err;
          }

          answered = true;
          archiveInfo = inspectArchive(headerData);
          inspectedHeader = headerData;

          // For 7z archives, fetch end-of-archive metadata for full file listing
          // Must use ALL segments from ALL parts (in order) since the 7z end header
          // lives at the end of the entire concatenated archive, not just one part
          if (archiveInfo.format === '7z' && archiveInfo.files.length === 0) {
            const allArchiveSegments = collectAllArchiveSegments(archiveFiles);
            log(`[7z] Fetching end metadata (${allArchiveSegments.length} segments across all parts)...`);
            let endSocket: net.Socket | tls.TLSSocket | undefined;
            if (pool) {
              endSocket = await pool.acquire(inspectionProvider);
            }
            try {
              const enhanced = await download7zEndMetadata(
                headerData,
                allArchiveSegments,
                {
                  host: inspectionProvider.host,
                  port: inspectionProvider.port,
                  useTLS: inspectionProvider.useTLS,
                  username: inspectionProvider.username,
                  password: inspectionProvider.password
                },
                endSocket,
                password,
              );
              if (enhanced) {
                archiveInfo = enhanced;
                log(`[7z] End metadata: ${enhanced.files.length} files, encrypted=${enhanced.encrypted}`);
              }
              // Only release on success — socket state is clean
              if (endSocket && pool) {
                pool.release(inspectionProvider, endSocket);
                endSocket = undefined;
              }
            } catch (err) {
              // On error, destroy socket — it may have partial/buffered data
              if (endSocket) {
                try { endSocket.destroy(); } catch {}
                endSocket = undefined;
              }
              warn(`[7z] End metadata fetch failed: ${(err as Error).message}`);
              // This provider could not answer for the archive: the next one is asked, as for the header.
              archiveInfo = null;
              answered = false;
              throw err;
            }
          }

          // Extract container type from archive file listing
          if (!containerType && archiveInfo.files.length > 0) {
            containerType = containerTypeOf(videosInArchive(archiveInfo.files, release)[0]?.name);
          }

          log(`Archive: ${archiveInfo.format}, encrypted=${archiveInfo.encrypted}, compression=${archiveInfo.compression}, ${archiveInfo.files.length} files${containerType ? ` [${containerType}]` : ''}`);
          if (archiveInfo.files.length > 0) {
            log(`  files: ${archiveInfo.files.slice(0, 3).map(f => named(f.name)).join(', ')}`);
          }

          break; // Inspection succeeded — stop trying providers
        } catch (err) {
          warn(`⚠️ Archive inspection failed (${inspectionProvider.name}): ${(err as Error).message}`);
          if (!answered && !(err instanceof ArticleAnswerError && err.missing)) unanswered = true;
        }
      }
      // As for the samples: what a provider could not answer says nothing of the Source.
      if (!archiveInfo && unanswered) throw new Error('The archive header could not be read from every provider');
    }

    // Pass only what AltMount streams; decided before any segment is sampled
    if (fileType === 'archive') {
      const names = { checked: extractFilename(fileToCheck.subject), parts: archiveFiles.map(f => extractFilename(f.subject)) };
      const blockedBecause = whyAltMountCannotStream(archiveInfo, names, release, nzbPassword?.from);
      if (blockedBecause) {
        log(`→ Blocked: ${named(blockedBecause)}`);
        return {
          status: 'blocked',
          message: blockedBecause,
          playable: false,
          password,
          containerType,
        };
      }
      // An archive whose files name other episodes of the season and not the asked one, or are all extras:
      // blocked for that episode only, before a segment is sampled. Only when the list read is the whole
      // release's: not one of several archives' (one per episode, an Extras.7z), nor one part of a RAR pack's.
      const asked = seasonEpisodeOf(options.episodePattern);
      const lacks = asked && listsWholeRelease(archiveInfo, fileToCheck, archiveFiles) && whyReleaseLacksEpisode(archiveVideoNames(archiveInfo), asked.season, asked.episode)?.reason;
      if (lacks) {
        log(`→ Blocked: ${named(lacks)}`);
        return { status: 'blocked', message: lacks, playable: false, password, containerType, episodeOnly: true };
      }
      // The part's first article the header read took is remembered for Unscramble, so the prepare does not read
      // it again. The check reads no other part's first article: a Scrambled RAR set's are read
      // once, by Unscramble, for the Source being prepared, which refuses the set when one is missing.
      if (archiveInfo?.format === 'rar5' && inspectedHeader) noteFirstArticle(fileToCheck.segments[0].messageId, inspectedHeader);
      // The video's length, from the header read: when the archive holds the video first (for an episode, the asked
      // episode's file), it starts within it. Another file first (a pack's first episode, a sample) gives none.
      const first = archiveInfo?.files[0]?.name;
      const wantedFirst = first !== undefined && isWantedVideo(first, options.episodePattern);
      if (wantedFirst && inspectedHeader) seen.videoLength = videoLengthInArchive(inspectedHeader);
    }

    // Sample articles from the selected file
    const segments = fileToCheck.segments;

    // A plain video's length, from its first article, before the samples.
    if (fileType === 'video' && segments.length > 0) {
      seen.videoLength = await readPlainVideoLength(segments[0].messageId, providers, pool);
      if (seen.videoLength !== undefined) log(`Length: ${(seen.videoLength / 60).toFixed(1)} min`);
    }

    if (segments.length === 0) {
      return {
        status: 'blocked',
        message: 'No segments found',
        playable: false,
        password,
        containerType,
      };
    }

    // For multi-part archives, spread samples across different parts for better coverage
    // For single video files or single archives, sample within the single file
    let samplesToCheck: string[];
    const multiPartSamples = fileType === 'archive'
      ? selectMultiPartSamples(archiveFiles, options.sampleCount)
      : [];

    if (multiPartSamples.length > 0) {
      samplesToCheck = multiPartSamples;
      log(`Multi-part: sampling across ${samplesToCheck.length} parts`);
    } else {
      // Single-file sampling: spread across segments within the file
      // 3 samples: first, middle, last — faster
      // 7 samples: spread across file at 0%, 20%, 40%, 50%, 60%, 80%, 100% — more thorough
      samplesToCheck = [...new Set(
        (options.sampleCount === 3
          ? [
              segments[0]?.messageId,                                    // First
              segments[Math.floor(segments.length * 0.5)]?.messageId,   // Middle
              segments[segments.length - 1]?.messageId                   // Last
            ]
          : [
              segments[0]?.messageId,                                    // First
              segments[Math.floor(segments.length * 0.2)]?.messageId,   // 20%
              segments[Math.floor(segments.length * 0.4)]?.messageId,   // 40%
              segments[Math.floor(segments.length * 0.5)]?.messageId,   // Middle
              segments[Math.floor(segments.length * 0.6)]?.messageId,   // 60%
              segments[Math.floor(segments.length * 0.8)]?.messageId,   // 80%
              segments[segments.length - 1]?.messageId                   // Last
            ]
        ).filter(Boolean)
      )];
    }

    log(`Checking ${samplesToCheck.length} segments across ${providers.filter(p => p.enabled).length} provider(s)`);

    // Multi-provider check with fallback
    const result = await checkArticlesMultiProvider(providers, samplesToCheck, pool);
    const usedBackup = result.providersUsed.some(p => p.type === 'backup');
    const providerNames = result.providersUsed.map(p => `${p.name} (${p.found}/${p.total})`);

    log(`Result: ${result.totalExists}/${samplesToCheck.length} found (${providerNames.join(', ')})`);

    // All samples exist
    if (result.totalExists === samplesToCheck.length) {
      const backupNote = usedBackup ? ' (with backup)' : '';

      if (fileType === 'video') {
        log(`→ Verified${backupNote}`);
        return {
          status: 'verified',
          message: `Verified (${samplesToCheck.length} samples checked${backupNote})`,
          playable: true,
          providersUsed: providerNames,
          password,
          containerType,
        };
      }
      // An archive gets here only when the pass rule found it stored
      log(`→ Verified: stored archive${backupNote}`);
      return {
        status: 'verified_stored',
        message: `Stored archive (${samplesToCheck.length} samples checked${backupNote})`,
        playable: true,
        providersUsed: providerNames,
        password,
        containerType,
      };
    }

    // Some missing — blocked
    if (result.totalMissing > 0) {

      const providerInfo = providerNames.length > 1
        ? ` (checked ${providerNames.length} providers)`
        : '';
      log(`→ Blocked: ${result.totalMissing}/${samplesToCheck.length} missing${providerInfo}`);
      return {
        status: 'blocked',
        message: `Missing ${result.totalMissing} of ${samplesToCheck.length} segments${providerInfo}`,
        playable: false,
        providersUsed: providerNames,
        password,
        containerType,
        ...(episodeOnly ? { episodeOnly } : {}),
      };
    }

    log('→ Error: unexpected state');
    return {
      status: 'error',
      message: 'Could not verify all articles',
      playable: false,
      providersUsed: providerNames,
      password,
      containerType,
    };

  } catch (error) {
    if (error instanceof CircuitChangedError) {
      onCircuitAbort?.();
      return {
        status: 'error',
        message: 'Skipped: VPN circuit verification failed',
        playable: false
      };
    }
    const errorMsg = (error as Error).message;
    console.error(`❌ Health check error for ${nzbUrl}:`, errorMsg);
    return {
      status: 'error',
      message: `Check failed: ${errorMsg}`,
      playable: false
    };
  }
}
