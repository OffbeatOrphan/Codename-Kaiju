/**
 * Stream Handler
 * Main stream preparation pipeline with 302 redirect to the video route (/v, src/routes/play.ts).
 * Handles NZB submission -> job polling -> video discovery -> redirect,
 * with Regeneration on failure and self-redirect to reset Stremio's timer.
 */

import { Request, Response as ExpressResponse } from 'express';
import { config as globalConfig } from '../config/index.js';
import { pipeline } from 'stream';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { getActiveBackend, isForgottenVideo, isSourceFailure, type Backend, type BackendSource } from '../backends/index.js';
import { getOrCreateStream, isPreparing, setPrepareFn, cleanupExpiredCache, isVideoPathBroken, markVideoPathBroken, clearVideoPathBroken, type PlaySource } from './streamCache.js';
import { recall, keyOf, sourcesOf } from './sourceMemory.js';
import { logPlayed, logPlayFailed } from '../utils/stepTiming.js';
import { playedFrom, failedFor } from './searchMemory.js';
import { pressOf, type PlayRecord, type Press } from '../status/plays.js';
import { getRegenerationGroup, addToRegenerationGroup } from './regeneration.js';
import { biomeOf, inHuntOrder } from './biomeHunt.js';
import { NEVER_PLAYS_PATH } from '../addon/playerPaths.js';
import { backupsOf } from './backupAsk.js';
import { getDeliveryLog, isPlayEntryActive } from './utils.js';
import { episodeOf, episodeForTile, playContextOfTile, playManifestKey, sessionOfProfile, type PlayContext } from './playContext.js';
import { blockedCheckFailure, claimSession, getSessionPromise, getSessionBackups, isHealthyCheck, playEntryFromCandidates, runBackendCheck, SourceOnlyCheckError, walkFoundNothing, type PlayBackupStream } from './playEntry.js';
import { hasBigHole, preparedAgain } from './playingFile.js';
import { WalkLimits, WALK_MAX_GRABS } from './walk.js';
import { grabRelease, indexersLeft, markSourceAlone, refusedBy, ReleaseGrabError } from './releaseGrab.js';
import { linkedSource, linkRefsOf } from './streamLinks.js';
import { encodeTileEnvelope, parseTilePayload } from './redirectHelpers.js';
import { serveVideo } from './delivery.js';
import { keepAlive } from './keepAlive.js';
import { resolveBaseUrl } from '../utils/urlHelpers.js';
import { tuningInt } from '../config/tuning.js';
import { lookUpOdd, TITLE_LOOKUP_CAP_MS } from '../lookups/nameLookup.js';
import { LinkGoneError } from '../backends/nzbGrab.js';
import type { StreamData, RegenerationCandidate, RegenerationGroup, ReleaseSource } from './types.js';
import { named } from '../utils/appLog.js';

const pipelineAsync = promisify(pipeline);

// Register prepareStream into the cache to break the circular import
// (streamCache needs to call prepareStream, but importing it directly would create a cycle)
setPrepareFn(prepareStream);

// ============================================================================
// Streaming Log Throttle
// ============================================================================
// During Regeneration, the same stream title may trigger multiple
// self-redirects and Regeneration attempts. Track request counts per stream
// and emit a compact summary every STREAM_LOG_INTERVAL_MS to avoid
// flooding the console with repetitive log lines.

const STREAM_LOG_INTERVAL_MS = 30_000;   // 30 seconds
const STREAM_LOG_STATE_TTL_MS = 3_600_000; // 1 hour — evict stale entries to prevent unbounded growth
// On a fresh play request, stop waiting for the
// first source after this long and try the next one. The first source is NOT
// cancelled or marked dead: it keeps preparing in the stream cache, so it is
// ready next time. Only applies when the Play entry gives a next candidate.
// A player may give up on a source at about 42 s (30 s soft + 12 s hard), so 25 s
// leaves room for the backup. 0 disables.
// The one exception to the rule that the next Source is prepared only when the
// one being played fails: a first
// Source still loading after 25 s gets the next one beside it, and whichever is
// ready first plays.
// A tuning number (PLAY_FIRST_SOURCE_SWITCH_MS): set with the dev switch on.
const firstSourceSwitchMs = (): number => tuningInt('PLAY_FIRST_SOURCE_SWITCH_MS', 25_000, 0);
const DEDUP_CACHE_TTL_MS = 600_000;      // 10 min — covers a typical play session's seeks/probes without library-check overhead; eviction mid-session self-heals via the broken-path marker + live videoPathExists gate
const LOBBY_LOG_THROTTLE_MS = 15_000; // Suppress repeat "Lobby: serving" lines for one video within this window (matches /stream hit throttle)
// Self-redirects (keepAlive.ts) carry inside the `t` envelope:
//   rc — redirect count: how many self-redirects have occurred (prevents infinite loops)
//   ci — candidate index: which Regeneration candidate to resume at (avoids restarting from 0)

interface StreamLogState {
  requests: number;
  disconnects: number;
  lastLogAt: number;
  /** True once the first request for this title has been logged in full */
  seenFirst: boolean;
}

const streamLogState = new Map<string, StreamLogState>();
const deadSkipLoggedGroups = new Map<string, number>(); // key → timestamp for TTL cleanup
const lobbyServeLogged = new Map<string, number>(); // videoPath → when the lobby last said it serves it

// Delivery log lives in utils.ts to avoid circular dep between streamCache and streamHandler.
const lastDeliveryLog = getDeliveryLog();

/**
 * Returns true if this request should be logged in detail.
 * Otherwise increments counters and periodically emits a summary line.
 */
function shouldLogStreamRequest(title: string, event: 'request' | 'disconnect'): boolean {
  const now = Date.now();
  let state = streamLogState.get(title);

  if (!state) {
    state = { requests: 0, disconnects: 0, lastLogAt: now, seenFirst: false };
    streamLogState.set(title, state);
  }

  if (event === 'request') state.requests++;
  if (event === 'disconnect') state.disconnects++;

  // Always log the first request in full
  if (!state.seenFirst) {
    state.seenFirst = true;
    state.lastLogAt = now;
    state.requests = 0;
    state.disconnects = 0;
    return true;
  }

  // Emit a summary line every interval
  if (now - state.lastLogAt >= STREAM_LOG_INTERVAL_MS) {
    const reqs = state.requests;
    const discs = state.disconnects;
    state.requests = 0;
    state.disconnects = 0;
    state.lastLogAt = now;
    if (reqs > 0 || discs > 0) {
      console.log(`  \u{1F4CA} Streaming ${named(title)}: ${reqs} request${reqs !== 1 ? 's' : ''}, ${discs} disconnect${discs !== 1 ? 's' : ''} in last ${STREAM_LOG_INTERVAL_MS / 1000}s`);
    }
    // Evict stale entries to prevent unbounded map growth
    for (const [key, s] of streamLogState) {
      if (now - s.lastLogAt > STREAM_LOG_STATE_TTL_MS) streamLogState.delete(key);
    }
    for (const [key, entry] of lastDeliveryLog) {
      if (now - entry.at > STREAM_LOG_STATE_TTL_MS) lastDeliveryLog.delete(key);
    }
    for (const [key, ts] of deadSkipLoggedGroups) {
      if (now - ts > STREAM_LOG_STATE_TTL_MS) deadSkipLoggedGroups.delete(key);
    }
    for (const [key, ts] of lobbyServeLogged) {
      if (now - ts > STREAM_LOG_STATE_TTL_MS) lobbyServeLogged.delete(key);
    }
    return false;
  }

  return false;
}

/**
 * Check if an error represents a client disconnect (seek, stop, navigation).
 * These are normal during video playback and should not be treated as failures.
 */
function isClientDisconnect(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException & { code?: string; message?: string };
  const code = err?.code || '';
  const message = err?.message || '';
  return code === 'ERR_STREAM_PREMATURE_CLOSE'
    || code === 'ECONNABORTED'
    || code === 'ERR_CANCELED'
    || code === 'ECONNRESET'
    || message === 'aborted'
    || message.includes('aborted');
}

// ── Stremio request dedup ────────────────────────────────────────────
// Caches successful deliveries for 10 min to deduplicate Stremio's rapid
// sequential requests (catalog browse → detail → play → range) and to
// short-circuit seeks in inline-proxy mode so they skip library check.
// Completely outside the cache pipeline — doesn't interfere with library checks.

// It holds the video only: every request is served by the one Delivery.
interface CachedDelivery { streamData: StreamData; timestamp: number; played: RegenerationCandidate; profileKey: string }
const recentDeliveries = new Map<string, CachedDelivery>();

function cleanupRecentDeliveries(): void {
  const now = Date.now();
  for (const [key, entry] of recentDeliveries) {
    if (now - entry.timestamp > DEDUP_CACHE_TTL_MS) recentDeliveries.delete(key);
  }
}

/** Entries (address and `t` payload) whose `played` line went out in the last 15 s: one line per press, not per Range
 *  probe or seek. Each list's entries have their own payload, so every press from a new list writes its line. */
const playedLogged = new Set<string>();
const PLAYED_LOG_TTL_MS = 15_000;

/** The press's `played` step line: this Source's video is served now, with (dev switch) the episode's numbers
 *  Codename: Kaiju asked it by, so the check's verdict can judge a release named by its number. Search memory
 *  learns the way that found it. */
function logPlayedOnce(req: Request, source: PlayedSource, videoPath: string | undefined, press: Press | undefined, play: PlayContext | undefined): void {
  showingPlayed(source, videoPath, press, play, `${req.params.filename ?? '-'}::${typeof req.query.t === 'string' ? req.query.t : ''}::${source.title}`);
}

/** The Source a showing played, as its `played` line names it. */
export type PlayedSource = { title: string; indexerName?: string; flow?: string; proof?: string; foundBy?: string[] };

/**
 * A showing played: its press ends on the Status page as played, Search memory learns the way that
 * found the Source, and the `played` step line goes out, naming the Source's flow, proof and (dev switch) numbers. The
 * one maker of it: a Player's press, and setup's Poke the Beast. `once`: the entry whose line went out in the last 15 s
 * is not written again (a Range probe or a seek). Returns what the Status page recorded.
 */
export function showingPlayed(source: PlayedSource, videoPath: string | undefined, press: Press | undefined, play: PlayContext | undefined, once?: string): PlayRecord | undefined {
  // The Status page's play: this press played now (a repeat of an ended press is ignored there).
  const recorded = press?.played(source.title, source.indexerName);
  playedFrom(play, source);
  if (once !== undefined) {
    if (playedLogged.has(once)) return recorded;
    playedLogged.add(once);
    setTimeout(() => playedLogged.delete(once), PLAYED_LOG_TTL_MS).unref?.();
  }
  logPlayed(source.title, source.indexerName, { flow: source.flow, proof: source.proof, video: videoPath?.split('/').pop(), numbers: play?.flow?.numbers });
  return recorded;
}

/** The lobby's line for a press of the Play enpoke the beast serves, once per video in LOBBY_LOG_THROTTLE_MS (range probes and seeks repeat it). */
function logLobbyServe(sessionKey: string, videoPath: string): void {
  const now = Date.now();
  const last = lobbyServeLogged.get(videoPath);
  if (last !== undefined && now - last < LOBBY_LOG_THROTTLE_MS) return;
  lobbyServeLogged.set(videoPath, now);
  console.log(last === undefined ? `▶️ Lobby: serving the Play entry's result for ${sessionKey}` : `▶️ Lobby: cached resolve served (sk=${sessionKey})`);
}

// ============================================================================
// Stream Preparation Pipeline
// ============================================================================

/** A Source the walk-on's limits hold back: not tried, so not failed and not dead. */
class WalkLimitError extends Error {
  /** True when the walk made its 30 grabs: it ends as if the list had run out. Else the Source's indexer refused. */
  constructor(message: string, readonly ceiling: boolean) { super(message); this.name = 'WalkLimitError'; }
}

/**
 * The grab of a clicked list entry's walk-on: The Play entry's Walk's grab of a Release
 * (grabRelease: its fastest indexer's NZB, another's when that fetch fails), under the walk's limits. A Release
 * every indexer of which refused earlier in the walk, or one past its 30 grabs, is not grabbed (WalkLimitError). Every
 * Source gone or bad is a Source failure (dead for every episode); a refusal skips the indexer for the rest of the walk,
 * said once, and leaves the Release alive. Returns the Source whose NZB was fetched.
 */
async function grabForWalk(release: PlaySource, walk: WalkLimits | undefined, play: PlayContext | undefined, logPrefix: string): Promise<ReleaseSource> {
  const indexers = sourcesOf(release).map(s => s.indexerName ?? '');
  if (walk && indexers.every(i => walk.skips(i))) throw new WalkLimitError(`${indexers.join(', ')} refused a grab earlier in this Walk: passed by`, false);
  const turn = walk?.grab() ?? 'grab';
  if (turn !== 'grab') {
    if (turn === 'ceiling') console.log(`${logPrefix}\u{1F6D1} Walk stopped: ${walk!.grabCount} grabs, the most one Walk makes — ending as if the list had run out`);
    throw new WalkLimitError(`the Walk made its ${WALK_MAX_GRABS} grabs`, true);
  }
  const skipped = (refused: string[]) => {
    for (const indexer of refused) {
      if (walk?.refused(indexer)) console.log(`${logPrefix}⏭️ ${indexer} refused a grab: skipped for the rest of the Walk, its Sources kept`);
    }
  };
  try {
    const { source, refused } = await grabRelease(release, { play, skips: walk ? i => walk.skips(i) : undefined, logPrefix });
    skipped(refused);
    return source;
  } catch (err) {
    skipped(refusedBy(err));
    throw err;
  }
}

/** A failure that says nothing of the Release: its indexers refused, its links were gone, or an indexer's NZB had a hole. */
const isNoVerdict = (err: unknown): boolean =>
  (err instanceof WalkLimitError && !err.ceiling) || err instanceof SourceOnlyCheckError
  || (err instanceof ReleaseGrabError && (!err.isBadSource || err.linkGone));

/** Whether an indexer that has not refused in this walk has a Source of the Release that is not dead. */
const canBeFetched = (release: PlaySource, walk: WalkLimits, play: PlayContext | undefined): boolean =>
  indexersLeft(release, play).some(i => !walk.skips(i));

/**
 * Complete stream preparation pipeline:
 * 0. Already prepared on the Backend, or remembered ready (and its first byte still served)?
 * 1. The grab, under the walk's limits (`walk`, a clicked list entry's walk-on)
 * 2. Play-time check: only a healthy Source goes on (one indexer's NZB at fault alone: back to 1 for another indexer's)
 * 3. Hand the Source to the Backend and wait for its video (its NZB asked for again and gone: back to 1 too)
 * 4. Probe the first byte
 */
export async function prepareStream(playSource: PlaySource, play?: PlayContext, logPrefix = '', walk?: WalkLimits): Promise<StreamData> {
  const { nzbUrl, title, isSeasonPack, indexerName } = playSource;
  const contentType = play?.type || undefined;
  // The Backend is sent the file pattern, which for a daily show also finds the file named by its aired date.
  const episodePattern = episodeOf(play).filePattern;
  const backend = getActiveBackend();
  const source: BackendSource = { nzbUrl, title, contentType, episodePattern, episodesInSeason: play?.episodesInSeason, isSeasonPack, indexerName };
  const budgetStart = Date.now();

  console.log(`\n${logPrefix}\u{1F3AC} Preparing stream (${backend.label}): ${named(title)}${episodePattern ? ` (selecting ${episodePattern})` : ''} [${contentType || 'unknown'}] \u23F1\uFE0F no limit`);

  // Step 0: Already prepared? Authoritative freshness signal for
  // already-downloaded content. Runs unconditionally: it's the primary defense
  // against re-submitting a Source whose video already exists on the Backend,
  // and against serving stale in-memory cache paths (readyCache) after the
  // Backend evicts content.
  const existing = await backend.findPrepared(source, { logPrefix });
  if (existing) {
    if (isVideoPathBroken(existing.videoPath)) {
      console.log(`${logPrefix}\u{1F6AB} Prepared video skipped (video path broken): ${named(existing.videoPath)}`);
    } else {
      console.log(`${logPrefix}\u2705 Stream ready (${backend.label}, already prepared): ${named(title)}\n`);
      return existing;
    }
  }

  // Reuse what the Backend already made for the Source (the Source memory) when it is still there.
  // The probe is the freshness check here (stillPrepared would send the same request).
  const { ready } = recall(playSource, play);
  if (ready && !isVideoPathBroken(ready.videoPath)) {
    try {
      await backend.probe(ready, { logPrefix, title, source: indexerName });
      console.log(`${logPrefix}\u2705 Stream ready (${backend.label}, reused): ${named(title)}\n`);
      return ready;
    } catch (err) {
      markVideoPathBroken(ready.videoPath);
      if (!isSourceFailure(err) && !isForgottenVideo(err)) throw err;
    }
  }

  // Steps 1-3: hand the Source to the Backend and wait for its video, with no time limit of Codename: Kaiju's
  // (the Backend's own is the limit; keep-alive answers the player meanwhile).
  // The grab sorts the indexer's answer as the Play entry's Walk does; the check and the Backend use its NZB.
  // A Release: the Source whose NZB was fetched is the one checked and handed over.
  let fetched: BackendSource;
  let video: StreamData;
  for (;;) {
    let grabbed: ReleaseSource;
    try {
      grabbed = await grabForWalk(playSource, walk, play, logPrefix);
    } catch (err) {
      // A copy on another indexer joined the Release during the grab: that one is fetched.
      if (walk && isNoVerdict(err) && canBeFetched(playSource, walk, play)) continue;
      throw err;
    }
    fetched = { ...source, nzbUrl: grabbed.nzbUrl, indexerName: grabbed.indexerName };
    // Play-time check: a Source is checked before the Backend gets it, never handed over unchecked.
    // It is the only health check, so it runs whatever the Regeneration setting.
    try {
      const result = await runBackendCheck(backend.check, fetched);
      if (!isHealthyCheck(result)) {
        console.log(`${logPrefix}❌ Play-time check: ${result.status} (${result.message}) — not handed to the Backend`);
        if (result.status !== 'blocked') throw new Error(`Play-time check could not check the Source: ${result.message}`);
        const failure = blockedCheckFailure(result);
        throw result.sourceOnly ? new SourceOnlyCheckError(failure) : failure;
      }
      console.log(`${logPrefix}✅ Play-time check: healthy (${result.message})`);
      video = await backend.prepare(fetched, { logPrefix });
      break;
    } catch (thrown) {
      // The prepare asked for the NZB again, and the link is gone by now: that indexer's Source alone is at fault too.
      const err = thrown instanceof LinkGoneError ? new SourceOnlyCheckError(thrown) : thrown;
      if (!(err instanceof SourceOnlyCheckError)) throw err;
      // This indexer's NZB alone is at fault: its Source is dead, and the Release is grabbed from another indexer.
      const left = markSourceAlone(playSource, grabbed, play, err.failure);
      if (left.every(i => walk?.skips(i))) throw err;
      console.log(`${logPrefix}↪️ ${grabbed.indexerName}'s NZB is at fault alone: trying the Release's other Sources`);
    }
  }

  // Step 4: Verify the video is actually servable (first byte).
  try {
    await backend.probe(video, { logPrefix, title, source: fetched.indexerName });
  } catch (err) {
    markVideoPathBroken(video.videoPath);
    throw err;
  }
  preparedAgain(video.videoPath);

  const totalElapsed = Math.round((Date.now() - budgetStart) / 1000);
  console.log(`${logPrefix}\u2705 Stream ready (${backend.label}): ${named(title)} (${totalElapsed}s total)\n`);

  clearVideoPathBroken(video.videoPath);
  return video;
}

// ============================================================================
// Failure Video
// ============================================================================

const videoFile = (name: string): string =>
  path.resolve(fs.existsSync(path.resolve(`ui/dist/${name}`)) ? `ui/dist/${name}` : `ui/public/${name}`);
const FAILURE_VIDEO_PATH = videoFile('nzb_failure_video.mp4');
/** "This link is too old. Go back and open the title again": made as the failure video is, 3 hours of one still. */
const OPEN_AGAIN_VIDEO_PATH = videoFile('open_title_again_video.mp4');

/**
 * Serve a video that says why nothing plays (the failure video: a 3-hour static "Stream Unavailable" screen).
 * The extreme duration ensures Stremio never considers the episode "completed"
 * so it won't mark it as watched or auto-advance to the next episode.
 */
async function sendFailureVideo(req: Request, res: ExpressResponse, file = FAILURE_VIDEO_PATH): Promise<void> {
  try {
    const stat = fs.statSync(file);
    const fileSize = stat.size;

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');

    if (req.headers.range) {
      const match = req.headers.range.match(/bytes=(\d+)-(\d*)/);
      if (match) {
        const start = parseInt(match[1]);
        // Clients (ExoPlayer especially) probe ahead with ranges past EOF.
        // Out-of-range starts must answer 416, not throw on a negative
        // Content-Length. Clamp end when the requested upper bound exceeds
        // the file so 0-N requests with N >= fileSize still serve cleanly.
        if (start >= fileSize) {
          res.status(416);
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          res.end();
          return;
        }
        const end = match[2] ? Math.min(parseInt(match[2]), fileSize - 1) : fileSize - 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Content-Length', end - start + 1);
        const readStream = fs.createReadStream(file, { start, end });
        try {
          await pipelineAsync(readStream, res);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
            console.error('\u274C Failure video stream error:', err);
          }
        }
        return;
      }
    }

    res.status(200);
    res.setHeader('Content-Length', fileSize);
    const readStream = fs.createReadStream(file);
    try {
      await pipelineAsync(readStream, res);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        console.error('\u274C Failure video stream error:', err);
      }
    }
  } catch (fileErr) {
    console.error('\u274C Failed to serve failure video:', fileErr);
    if (!res.headersSent) res.status(500).end();
  }
}

// ============================================================================
// Express Handler
// ============================================================================

// ── A clicked list entry's walk-on ────────────
// Its limits (WalkLimits: 30 grabs, a refusing indexer skipped) are one Walk's across the requests of its play: a
// self-redirect resumes the walk-on with them. Keyed as the Stremio dedup is, by the clicked Source as the play asks.

const WALK_ON_IDLE_MS = 10 * 60_000; // a walk-on whose player never followed its self-redirect
/** `reached`: the order down to where the last self-redirect resumes, in a Biome whose questions are answered: a late
 *  Source that joins meanwhile goes in after it, so none is passed over. */
const walkOns = new Map<string, { limits: WalkLimits; touchedAt: number; reached?: RegenerationCandidate[]; profileKey: string }>();

/** The limits of the play's walk-on: the one under way (a self-redirect, or another request of the same click), else new ones. */
function walkOnOf(key: string, profileKey: string): WalkLimits {
  const now = Date.now();
  for (const [k, w] of walkOns) if (now - w.touchedAt > WALK_ON_IDLE_MS) walkOns.delete(k);
  let w = walkOns.get(key);
  if (!w) walkOns.set(key, w = { limits: new WalkLimits(), touchedAt: now, profileKey });
  w.touchedAt = now;
  return w.limits;
}

/** The play ended: a new click starts a new walk-on. */
function endWalkOn(limits: WalkLimits): void {
  for (const [k, w] of walkOns) if (w.limits === limits) walkOns.delete(k);
}

/** Forget cached deliveries and in-progress walk-ons for a Biome (after its answers change, its link is renewed, or
 *  it is deleted). */
export function clearProfileStreamState(manifestKey: string): void {
  for (const [k, entry] of recentDeliveries) {
    if (entry.profileKey === manifestKey) recentDeliveries.delete(k);
  }
  for (const [k, entry] of walkOns) {
    if (entry.profileKey === manifestKey) walkOns.delete(k);
  }
}

const sourceKey = (c: { nzbUrl: string; title: string }): string => `${c.nzbUrl}\u0000${c.title}`;

/** Whether a single candidate is still allowed by the play's current Biome rules. */
const isAllowedForPlay = (play: PlayContext | undefined, candidate: RegenerationCandidate): boolean =>
  !play || inHuntOrder(play, [candidate]).length > 0;

/** A list's Regeneration group in the order of its Biome's answers, its late Sources in their places and what never plays
 *  left out; the backups after the list's still. As it is for a Biome without answers. */
function inAnsweredOrder(group: RegenerationGroup): RegenerationGroup {
  if (!biomeOf(group.context)) return group;
  const listed = inHuntOrder(group.context, group.candidates.slice(0, group.backupsFrom));
  if (group.backupsFrom === undefined) return { ...group, candidates: listed };
  return { ...group, candidates: [...listed, ...inHuntOrder(group.context, group.candidates.slice(group.backupsFrom))], backupsFrom: listed.length };
}

/**
 * A clicked entry's hunt order: from the clicked Source down the list to its end, then from the top to the Source
 * above it (all the list's Sources after `sentinel` when the clicked one is not in the list). The backups asked when
 * every sure Source failed: their Sources, once they joined the list (`backupsFrom`), go after the order's last
 * sure Source, never before the clicked one, and their maybes after the list's, the unsure odd names of both last. `askAt`: where the hunt asks them, before they have.
 * `reached`: what the hunt has already come past, which keeps its places.
 */
function walkOnOrder(whole: RegenerationGroup, clicked: { nzbUrl: string; title: string }, sentinel?: RegenerationCandidate, reached: RegenerationCandidate[] = []): { order: RegenerationCandidate[]; askAt: number } {
  const group = inAnsweredOrder(whole);
  const clickedIdx = group.candidates.findIndex(c => c.nzbUrl === clicked.nzbUrl && c.title === clicked.title);
  const from = group.backupsFrom !== undefined && clickedIdx < group.backupsFrom ? group.backupsFrom : group.candidates.length;
  const listed = group.candidates.slice(0, from), backups = group.candidates.slice(from);
  const allowedSentinel = sentinel && isAllowedForPlay(group.context, sentinel) ? sentinel : undefined;
  const turned = clickedIdx >= 0
    ? [...listed.slice(clickedIdx), ...listed.slice(0, clickedIdx)]
    : [...(allowedSentinel ? [allowedSentinel] : []), ...listed];
  const allowedReachedKeys = reached.length > 0
    ? new Set(inHuntOrder(group.context, reached).map(sourceKey))
    : undefined;
  const allowedReached = allowedReachedKeys
    ? reached.filter(c => allowedReachedKeys.has(sourceKey(c)))
    : [];
  const past = new Set(allowedReached.map(sourceKey));
  const rotation = [...allowedReached, ...turned.filter(c => !past.has(sourceKey(c)))];
  const left = backups.filter(c => !past.has(sourceKey(c)));
  const sure = (c: RegenerationCandidate) => c.flow !== 'maybe';
  let askAt = rotation.length;
  while (askAt > 1 && !sure(rotation[askAt - 1])) askAt--;
  const unsure = (c: RegenerationCandidate) => c.flow === 'maybe' && c.nameCheck === 'unsure';
  const tail = rotation.slice(askAt), cameTo = tail.filter(c => past.has(sourceKey(c)));
  const maybes = [...tail.filter(c => !past.has(sourceKey(c))), ...left.filter(c => !sure(c))];
  return {
    order: [...rotation.slice(0, askAt), ...left.filter(sure), ...cameTo,
      ...(left.length > 0 ? [...maybes.filter(c => !unsure(c)), ...maybes.filter(unsure)] : maybes)],
    askAt,
  };
}

/** Key for Stremio request dedup and walk-on state: the Backend, the Biome (`manifestKey`), and the Source as the play
 *  asks for it (the Source memory's key). */
function dedupKey(backend: Backend, candidate: { nzbUrl: string; title: string }, play?: PlayContext, routeKey?: string): string {
  return `${backend.id}|${routeKey || playManifestKey(play)}|${keyOf(candidate, play)}`;
}

/**
 * Express handler for /play/stream endpoint
 * Supports Regeneration: if the chosen NZB fails, tries the next candidates
 * from the Regeneration group until one succeeds or all are exhausted.
 */
/** Searches a title's list again from its session key (manifest key, type, ID, season, episode) and answers its new
 *  Regeneration group's id: set by the add-on, which makes lists. None: a Play entry pressed after its list expired
 *  plays the failure video. */
export type Relist = (sessionKey: string) => Promise<string | undefined>;
let relist: Relist | undefined;
export function setRelist(fn: Relist): void {
  relist = fn;
}

export async function handleStream(
  req: Request,
  res: ExpressResponse,
): Promise<void> {
  const backend = getActiveBackend();
  const routeKey = typeof req.params.manifestKey === 'string' ? req.params.manifestKey : '';
  const groupForRoute = (id: string | undefined): RegenerationGroup | undefined => {
    if (!id) return undefined;
    const g = getRegenerationGroup(id);
    if (!g) return undefined;
    if (routeKey && playManifestKey(g.context) !== routeKey) return undefined;
    return g;
  };
  // Express returns string[] for repeated query keys (`?t=a&t=b`). Take the
  // most recent so the decoder treats it as a single string. Catches
  // accidental client double-set; not expected on the happy path.
  if (Array.isArray(req.query.t)) {
    const arr = req.query.t as unknown[];
    req.query.t = arr[arr.length - 1] as any;
  }

  // Tile URL is a single base64url-JSON envelope under `?t=`. iOS / Infuse
  // handoff truncates URLs at the first `&`, so all tile state is packed
  // into one query param. The envelope schema differs per tile type
  // (regular result tile vs Play entry lobby tile) but the encoding mechanism is
  // uniform; `parseTilePayload` runs all per-field type guards in one place
  // and returns a typed object the handler destructures cleanly.
  let nzbUrl: string;
  let title: string;
  let indexerName: string;
  let regenerationGroupId: string | undefined;
  let contentType: string | undefined;
  // What this play is for: the play context the list made, from its Regeneration group, or what the tile carries.
  let play: PlayContext | undefined;
  let tPackSessionKey: string | undefined;
  let tPackSp: string | undefined;
  let tPackUserPick = false;
  let tPackRc: number | undefined;
  let tPackCi: number | undefined;
  // The clicked Release's Sources on every indexer, and indexer language tags, from its Regeneration group.
  let clickedSources: ReleaseSource[] | undefined;
  let clickedIndexerLanguages: string[] | undefined;
  let clickedIndexerSubtitles: string[] | undefined;
  // The entry that says nothing found may play (streamBuilder.ts): there is nothing behind it.
  if (req.params.filename === NEVER_PLAYS_PATH && !req.query.t) {
    await sendFailureVideo(req, res);
    return;
  }
  const isPlayEntryPath = req.params.filename === 'play-entry';
  const payload = parseTilePayload(typeof req.query.t === 'string' ? req.query.t : undefined);
  regenerationGroupId = payload.fbg;
  tPackSessionKey = payload.sk && (!routeKey || sessionOfProfile(payload.sk, routeKey)) ? payload.sk : undefined;
  tPackRc = payload.rc;
  tPackCi = payload.ci;
  if (isPlayEntryPath) {
    // Play entry carries only sk + fbg (+ rc/ci on redirect). The lobby block
    // below uses sessionKey to find an existing Play entry session promise.
    nzbUrl = '';
    title = '';
    indexerName = '';
    play = groupForRoute(regenerationGroupId)?.context;
    contentType = play?.type;
  } else {
    // Regular result tile. Its Source is the one Codename: Kaiju keeps under the link's reference; the
    // Regeneration group, while it is there, adds the Release's other Sources. A link from before references, and
    // one whose Source is no longer kept, plays nothing: the viewer is told to open the title again.
    const linked = linkedSource(payload.ref);
    if (!linked) {
      console.log('🔗 A link made before an update, or no longer known: the viewer is told to open the title again');
      await sendFailureVideo(req, res, OPEN_AGAIN_VIDEO_PATH);
      return;
    }
    const group = groupForRoute(regenerationGroupId);
    const cand = group?.candidates.find(c => c.nzbUrl === linked.nzbUrl && c.title === linked.title);
    nzbUrl = linked.nzbUrl;
    title = linked.title;
    indexerName = cand?.indexerName ?? linked.indexerName;
    play = group?.context ?? playContextOfTile(payload, routeKey || undefined);
    contentType = group?.context.type ?? payload.ty;
    clickedSources = cand?.sources;
    clickedIndexerLanguages = cand?.indexerLanguages;
    clickedIndexerSubtitles = cand?.indexerSubtitles;
    tPackSp = payload.seasonpack === 1 ? '1' : undefined;
    tPackUserPick = true;
  }
  const userPick = tPackUserPick;
  const sessionKey = tPackSessionKey;

  // Play entry clicks send only `sk` (no nzb/title) and rely on the lobby block below.
  // Regular requests name a kept Source by now.
  const isPlayEntryRequest = !userPick && !!sessionKey && !nzbUrl && isPlayEntryActive();
  if (!isPlayEntryRequest && (!nzbUrl || !title)) {
    res.status(400).send('Missing required parameters: nzb, title');
    return;
  }

  const streamStartTime = Date.now();

  // The episode this play is for (e.g. "S02E05"), and for a daily show the file named by its aired date: the
  // file picker in a season pack matches either.
  const isSeasonPackRequest = (tPackSp ?? req.query.sp) === '1';

  // Build the list of candidates to try (primary first, then the ones Regeneration tries).
  // Skip the initial candidate when nzbUrl/title are empty (Play entry request case):
  // a sentinel with empty fields would cause prepareStream to scan the library root
  // if it survived past the fbg-expansion block (e.g. when fbg is set but the group
  // has expired).
  const sentinelCandidate: RegenerationCandidate | undefined = nzbUrl && title
    ? {
        nzbUrl, title, indexerName, isSeasonPack: isSeasonPackRequest, sources: clickedSources,
        ...(clickedIndexerLanguages ? { indexerLanguages: clickedIndexerLanguages } : {}),
        ...(clickedIndexerSubtitles ? { indexerSubtitles: clickedIndexerSubtitles } : {}),
      }
    : undefined;
  const candidates: RegenerationCandidate[] = [];
  if (sentinelCandidate && isAllowedForPlay(play, sentinelCandidate)) {
    candidates.push(sentinelCandidate);
  }

  const regenerationOn = isPlayEntryActive();

  // Check whether this request should produce field notess.
  // During Regeneration, a single stream title may generate multiple
  // self-redirect requests. shouldLogStreamRequest returns true for the
  // first request and then emits a compact summary every 30 s.
  const verbose = shouldLogStreamRequest(title, 'request');

  // Where a clicked entry's hunt asks the backups the list's search did not need, once every sure Source failed.
  let backupsAt: number | undefined;
  // Walk from clicked index through end of group, then wrap to top through clicked-1 — every untried candidate gets a
  // turn. Clicked NZB not found in group: the sentinel (skipped for Play entry requests or when blocked by the Biome) +
  // all group candidates, so the chain still has something to walk.
  const orderOf = (group: RegenerationGroup, reached?: RegenerationCandidate[]) => walkOnOrder(group, { nzbUrl, title },
    sentinelCandidate,
    biomeOf(group.context) ? reached : undefined);
  if (regenerationGroupId && regenerationOn) {
    const group = groupForRoute(regenerationGroupId);
    if (group) {
      const { order, askAt } = orderOf(group, nzbUrl ? walkOns.get(dedupKey(backend, { nzbUrl, title }, play, routeKey))?.reached?.slice(0, tPackCi ?? 0) : undefined);
      candidates.splice(0, candidates.length, ...order);
      if (group.backupsFrom === undefined && play && backupsOf(play.sessionKey)) backupsAt = askAt;
      if (verbose) console.log(`🔄 Regeneration group loaded: ${candidates.length} candidates`);
    }
  }

  // A failed list entry walks on down the whole list, a Walk whose limits (30 grabs) bound it.
  let maxCandidates = regenerationOn ? candidates.length : 1;
  // rc/ci are read first from the in-`t` envelope (so they survive iOS handoff
  // truncation). safeNum guards against NaN leaking from a malformed in-`t`
  // value (parseTilePayload drops non-numbers, but defense-in-depth here).
  const safeNum = (n: number | undefined): number | undefined =>
    typeof n === 'number' && !Number.isNaN(n) && n >= 0 ? n : undefined;
  const redirectCount = safeNum(tPackRc) ?? 0;
  // The time this request may keep the player waiting, and its self-redirect.
  const keep = keepAlive(req, redirectCount, streamStartTime);
  // The list's end is a place to resume at too, once this play's hunt came through all of it: only what comes back is left.
  const cameThrough = candidates.length > 0 ? walkOns.get(dedupKey(backend, candidates[0], play, routeKey))?.reached?.length ?? 0 : 0;
  const candidateStart = maxCandidates > 0
    ? Math.min(Math.max(0, safeNum(tPackCi) ?? 0), cameThrough === maxCandidates ? maxCandidates : maxCandidates - 1)
    : 0;
  // The Status page's play: this request's press, the one open for its title or a new one.
  const press = pressOf({
    key: sessionKey || candidates[0]?.nzbUrl || nzbUrl || 'unknown',
    sessionKey: sessionKey || play?.sessionKey,
    title: play?.flow ? (play.season !== undefined && play.episode !== undefined
      ? `${play.flow.name}, S${String(play.season).padStart(2, '0')}E${String(play.episode).padStart(2, '0')}`
      : `${play.flow.name}${play.flow.year ? ` (${play.flow.year})` : ''}`) : (candidates[0]?.title || title || 'A title'),
    releases: [...candidates, ...(regenerationGroupId ? groupForRoute(regenerationGroupId)?.candidates ?? [] : [])].map(c => c.title),
    fresh: redirectCount === 0 && candidateStart === 0,
    ...(routeKey ? { profileKey: routeKey } : {}),
  });
  if (redirectCount > 0 || candidateStart > 0) {
    console.log(`📦 Decoded rc=${redirectCount} ci=${candidateStart} from t-envelope`);
  }
  // Evict expired entries once before the loop
  cleanupExpiredCache();
  cleanupRecentDeliveries();

  // Stremio dedup: return cached delivery for subsequent requests on the same stream (within 10 min).
  // Catches seeks, probes, and dupes without re-running library check or re-submitting NZBs.
  // Only for fresh initial requests; self-redirects (ci > 0) bypass dedup to allow Regeneration.
  // Cache stores the *resolved* delivery (which may differ from the clicked NZB when Regeneration
  // walked past the click), so we don't gate on the clicked NZB's dead state; the cache hit is
  // already a known-good resolution.
  const isFreshRequest = candidateStart === 0;
  if (isFreshRequest && candidates.length > 0 && !isPlayEntryRequest) {
    {
      const key = dedupKey(backend, candidates[0], play, routeKey);
      const cached = recentDeliveries.get(key);
      if (cached && !isAllowedForPlay(play, cached.played)) {
        recentDeliveries.delete(key);
      } else if (cached
        && Date.now() - cached.timestamp < DEDUP_CACHE_TTL_MS
        && !isVideoPathBroken(cached.streamData.videoPath) && !hasBigHole(cached.streamData.videoPath)
        && await backend.stillPrepared(cached.streamData.videoPath)) {
        // Serve dupes / seeks / probes using the cached videoPath — no re-prep,
        // no library check, no submission. If the file is gone we fall through
        // to a fresh candidate loop via the live videoPathExists gate above.
        if (verbose) console.log(`📦 Stream dedup hit (delivered ${Math.round((Date.now() - cached.timestamp) / 1000)}s ago)`);
        logPlayedOnce(req, cached.played, cached.streamData.videoPath, press, play);
        await serveVideo(req, res, cached.streamData);
        return;
      }
    }
  }

  // ── Play entry lobby ─────────────────────────────────────────
  // When the Play entry is active and the user didn't explicitly pick a
  // stream tile (user_pick=1), await its session promise instead of starting
  // our own Backend submission. Self-redirect keeps ExoPlayer alive.
  // Set when the Play entry's Walk ended with no Source to play: the press then shows the failure video, it
  // does not walk the list a second time.
  let walkFoundNoSource = false;
  if (!userPick && isPlayEntryActive() && sessionKey) {
    // No session for this title (no Ambush: off, stopped by a newer list request, or a player that only
    // asks at play): The Play entry starts here, so the await-flow below picks up the new session promise.
    if (!getSessionPromise(sessionKey)) {
      let group = groupForRoute(regenerationGroupId);
      // Its list's group expired (a player keeps a list for hours; a group lives as long as the search cache):
      // the title's list is searched again, so the press plays, not the failure video.
      if (!group?.candidates?.length && relist) {
        console.log(`▶️ Play entry pressed after its list expired (sk=${sessionKey}, fbg=${regenerationGroupId}) — searching again`);
        const fresh = await relist(sessionKey).catch(err => { console.error('❌ Play entry search again failed:', err); return undefined; });
        if (fresh) {
          regenerationGroupId = fresh;
          group = groupForRoute(fresh);
        }
      }
      if (getSessionPromise(sessionKey)) {
        // The new list's Ambush began the title's Walk: the press waits on it below.
      } else if (!group?.candidates?.length) {
        console.log(`▶️ Play entry pressed but no Regeneration group (sk=${sessionKey}, fbg=${regenerationGroupId}) — falling through`);
      } else {
        console.log(`▶️ Play entry walk began on the press [${sessionKey}]`);
        // Its Walk reads the list's play context, so it looks for the episode the Ambush would have.
        playEntryFromCandidates(group.context, group.candidates, globalConfig.play!).catch(err => console.error('❌ Play entry error (on-tile-selection):', err));
      }
    }
    const sessionPromise = getSessionPromise(sessionKey);
    // This press waits on the session: a newer list request no longer stops it.
    claimSession(sessionKey);
    if (sessionPromise) {
      try {
        const waited = await keep.wait(sessionPromise);
        if (!waited.done) {
          // Still walking when this request's time is up: a self-redirect keeps the player waiting.
          keep.redirect(res);
          return;
        }
        const streamData = waited.value;

        // Verify the cached primary still exists on the Backend before serving. The broken-path marker short-circuits
        // when /v has just observed a 4xx/5xx (PROPFIND lies for evicted content
        // whose directory entry persists). Falls through to Play entry backups / fresh
        // resolution if either signal says the file is gone.
        if (isVideoPathBroken(streamData.videoPath) || hasBigHole(streamData.videoPath) || !await backend.stillPrepared(streamData.videoPath)) {
          throw new Error('Primary path no longer available');
        }

        // The Play entry resolved — deliver the stream
        logLobbyServe(sessionKey, streamData.videoPath);
        if (streamData.sourceTitle) {
          const fromGroup = groupForRoute(regenerationGroupId)?.candidates.find(c => c.title === streamData.sourceTitle);
          logPlayedOnce(req, { title: streamData.sourceTitle, indexerName: fromGroup?.indexerName, flow: fromGroup?.flow, proof: fromGroup?.proof, foundBy: fromGroup?.foundBy }, streamData.videoPath, press, play);
        }
        await serveVideo(req, res, streamData);
        return;
      } catch (err) {
        // Two reasons we land here:
        //   1. Primary path went dead mid-session — the Play entry block below
        //      iterates the session's vetted backups and serves the next one.
        //   2. Session promise rejected (all candidates exhausted) — no
        //      backups to regenerate on; the single-attempt path below kicks in.
        // The "primary path no longer available" message already logged the
        // first case; only log here for the second.
        walkFoundNoSource = walkFoundNothing(err);
        if ((err as Error).message !== 'Primary path no longer available') {
          console.log(`▶️ Lobby: session ended without resolution — falling through to single attempt`);
        }
      }
    }
  }

  // Play entry request (no nzb/title in URL). If the Lobby's primary is unavailable,
  // iterate the session's Play-entry-vetted backup streams and serve the first whose
  // videoPath still exists on the Backend — no candidate loop, no re-submit, no TTL
  // coupling. /v's _fb param bounces back to this tile URL on mid-stream break,
  // which re-enters here and picks the next backup (previous now missing).
  if (isPlayEntryRequest) {
    const playBackups = sessionKey ? getSessionBackups(sessionKey) : null;
    let usable: PlayBackupStream | undefined;
    for (const b of playBackups?.backupStreams ?? []) {
      if (isVideoPathBroken(b.videoPath)) continue;
      if (await backend.stillPrepared(b.videoPath)) { usable = b; break; }
    }
    if (usable) {
      const idxTag = usable.candidateIndex !== undefined ? `#${usable.candidateIndex} ` : '';
      console.log(`▶️ Play entry [${sessionKey}] Primary path no longer available — Regeneration on backup: ${idxTag}${named(usable.title)} [${usable.indexerName}]`);
      await serveVideo(req, res, usable);
      return;
    }
    if (walkFoundNoSource) {
      console.log(`▶️ Play entry: its Walk found no Source to play (sk=${sessionKey}) — serving failure video`);
      press.didNotPlay();
      await sendFailureVideo(req, res);
      return;
    }
    // Fall-through: after Play-entry-vetted backups exhausted, redirect to the first
    // untried Regeneration group candidate. Encoded as the canonical tile
    // envelope so the handler's user-pick path takes over; sequential
    // iteration walks the rest of the chain in one handleStream invocation,
    // skipping broken candidates via prepareStream's library-pre-check + dedup.
    const fallthroughGroup = groupForRoute(regenerationGroupId);
    const groupForFallthrough = fallthroughGroup && inAnsweredOrder(fallthroughGroup);
    const triedUrls = playBackups?.backupUrls ?? new Set<string>();
    const nextCandidate = (groupForFallthrough?.candidates ?? []).find(c => !triedUrls.has(c.nzbUrl));
    if (nextCandidate && groupForFallthrough) {
      const remaining = groupForFallthrough.candidates.filter(c => !triedUrls.has(c.nzbUrl)).length;
      const filename = encodeURIComponent(nextCandidate.title || 'stream');
      const fallthroughT = encodeTileEnvelope({
        ref: linkRefsOf([nextCandidate])[0],
        title: nextCandidate.title,
        // Carry the resolved type so an install whose Regeneration group
        // is later evicted still files this candidate under the right category.
        ...(contentType === 'movie' || contentType === 'series' ? { ty: contentType } : {}),
        ...(regenerationGroupId ? { fbg: regenerationGroupId } : {}),
        ...(sessionKey ? { sk: sessionKey } : {}),
        ...episodeForTile(groupForFallthrough.context, nextCandidate.isSeasonPack),
      });
      const fallthroughUrl = new URL(`${resolveBaseUrl(req)}${req.baseUrl}/stream/${filename}?t=${fallthroughT}`);
      console.log(`▶️ Play entry: ${playBackups?.backupStreams?.length ?? 0} Play entry backup(s) exhausted — falling through to Regeneration group (${remaining} candidate(s) remaining)`);
      res.redirect(302, fallthroughUrl.href);
      return;
    }

    const backupCount = playBackups?.backupStreams?.length ?? 0;
    const sessionExists = sessionKey ? getSessionPromise(sessionKey) !== null : false;
    if (backupCount > 0) {
      console.log(`▶️ Play entry: ${backupCount} backup(s) checked but all broken — serving failure video`);
    } else if (sessionExists) {
      console.log(`▶️ Play entry: session active but no backups produced (sk=${sessionKey}) — serving failure video`);
    } else {
      console.log(`▶️ Play entry: no session for sk=${sessionKey} (expired or never triggered) — serving failure video`);
    }
    press.didNotPlay();
      await sendFailureVideo(req, res);
    return;
  }

  const deadSkipKey = regenerationGroupId || nzbUrl;
  const logDeadSkips = !deadSkipLoggedGroups.has(deadSkipKey);

  // Build candidate order.
  // user_pick: a failed list entry walks on down the list, the only way.
  // Otherwise (Play entry click): prefer the Play entry's pre-vetted backups, then
  // resume sequential from after the last vetted URL.
  const sessionBackups = sessionKey ? getSessionBackups(sessionKey) : null;
  if (userPick && redirectCount === 0) {
    console.log(`🎯 User-pick attempt: sk=${sessionKey || 'none'}, fbg=${regenerationGroupId || 'none'}`);
  }
  const candidateOrder: number[] = [];

  // A failed list entry walks on as a Walk: its limits go on across the play's self-redirects
  // and end with it any other way (served, the failure video, the lobby, the player gone).
  const profileKey = routeKey || playManifestKey(play);
  const walk = candidates.length > 0 ? walkOnOf(dedupKey(backend, candidates[0], play, routeKey), profileKey) : undefined;

  // The Releases above `end` the hunt came past with no verdict (`noVerdict`), for which a copy on another indexer has
  // joined since: tried again, once a request.
  const cameBack = new Set<string>();
  const isMaybe = (i: number) => candidates[i].flow === 'maybe';
  const comeBack = (end: number): number[] => {
    if (!walk || !userPick) return [];
    return candidates.slice(0, end).flatMap((c, i) =>
      (walk.noVerdict.has(sourceKey(c)) && !cameBack.has(sourceKey(c)) && canBeFetched(c, walk, play) ? [i] : []));
  };
  /** Prepare a Source for this hunt, and note whether the hunt has a verdict on it: here and not in the prepare, which
   *  another hunt may have begun. An indexer that refused it there is one this hunt skips too. */
  const prepareFor = (candidate: RegenerationCandidate): Promise<StreamData> => {
    const prepared = getOrCreateStream(candidate, play, { verbose, walk });
    prepared.catch(err => {
      if (isNoVerdict(err)) walk?.noVerdict.add(sourceKey(candidate));
      else walk?.noVerdict.delete(sourceKey(candidate));
      for (const indexer of refusedBy(err)) walk?.refused(indexer);
    });
    return prepared;
  };
  const takeUp = (back: number[]): number[] => { for (const i of back) cameBack.add(sourceKey(candidates[i])); return back; };
  /** The clicked entry's hunt from `start` on: what came back goes before the rest of its kind, sure or maybe. A maybe
   *  waits while the backups are still to be asked, as their sure Sources go before it. */
  const orderFrom = (start: number): number[] => {
    const back = takeUp(comeBack(start).filter(i => backupsAt === undefined || !isMaybe(i)));
    const onward = Array.from({ length: Math.max(0, maxCandidates - start) }, (_, k) => start + k);
    const firstMaybe = onward.findIndex(isMaybe), at = firstMaybe < 0 ? onward.length : firstMaybe;
    return [...back.filter(i => !isMaybe(i)), ...onward.slice(0, at), ...back.filter(isMaybe), ...onward.slice(at)];
  };

  if (userPick) {
    // Walk results from clicked through end. Skip the vetted-backup-priority branch.
    candidateOrder.push(...orderFrom(candidateStart));
  } else if (sessionBackups?.backupUrls?.size && candidates.length > 0) {
    for (let i = candidateStart; i < maxCandidates; i++) {
      if (sessionBackups.backupUrls.has(candidates[i].nzbUrl)) candidateOrder.push(i);
    }
    const lastVettedIdx = sessionBackups.lastVettedUrl
      ? candidates.findIndex(c => c.nzbUrl === sessionBackups.lastVettedUrl)
      : -1;
    for (let i = Math.max(candidateStart, lastVettedIdx + 1); i < maxCandidates; i++) {
      if (!sessionBackups.backupUrls.has(candidates[i].nzbUrl)) candidateOrder.push(i);
    }
  } else {
    for (let i = candidateStart; i < maxCandidates; i++) candidateOrder.push(i);
  }

  /** Serve a Source's video, and remember the delivery for Stremio's next requests of the play (dedup).
   *  Returns false without sending a response if the Biome's rules lowered mid-prepare and now block this candidate. */
  const deliver = async (candidate: RegenerationCandidate, streamData: StreamData): Promise<boolean> => {
    // A disconnected player got no video, so do not remember the delivery or say it played.
    if (req.socket.destroyed) return true;
    // Re-check current Biome rules in case the screen cap was lowered while this copy was preparing.
    if (!isAllowedForPlay(play, candidate)) return false;
    // Cache delivery for Stremio request dedup (10 min TTL) — populated BEFORE
    // delivery so concurrent probes from Stremio land on the dedup path instead
    // of triggering another prep.
    // Key on candidates[0] (the URL the client requested) so subsequent client
    // requests for the same click hit dedup, even when Regeneration walked
    // past the click and resolved a later candidate.
    const dedupCandidate = candidates[0] ?? candidate;
    const profileKey = routeKey || playManifestKey(play);
    recentDeliveries.set(dedupKey(backend, dedupCandidate, play, routeKey), { streamData, timestamp: Date.now(), played: candidate, profileKey });
    // Also key on the resolved candidate's URL so direct second-clicks of the
    // resolved tile (different click URL) also dedup.
    if (candidate !== dedupCandidate) {
      recentDeliveries.set(dedupKey(backend, candidate, play, routeKey), { streamData, timestamp: Date.now(), played: candidate, profileKey });
    }
    logPlayedOnce(req, candidate, streamData.videoPath, press, play);
    await serveVideo(req, res, streamData);
    return true;
  };

  // The first Source the first-Source switch left preparing, to go back to if every later one fails.
  let warming: number | undefined;

  let walkGoesOn = false;
  const selfRedirect = (i: number) => {
    walkGoesOn = true;
    const walkOn = candidates.length > 0 ? walkOns.get(dedupKey(backend, candidates[0], play, routeKey)) : undefined;
    if (walkOn) walkOn.reached = candidates.slice(0, Math.max(i, walkOn.reached?.length ?? 0));
    keep.redirect(res, i);
  };
  res.once('close', () => { if (!walkGoesOn && walk) endWalkOn(walk); });

  // The go-back: in walk-on mode, the first Source the first-Source switch left preparing (or ready meanwhile),
  // waited for in this request's time, else a self-redirect resumes at it. 'unusable' when it is dead, or neither
  // preparing nor ready; 'stopped' when it was served, the play redirected or the player left.
  let wentBack = false;
  const goBack = async (why: string): Promise<'stopped' | 'failed' | 'unusable'> => {
    if (wentBack || !userPick || !(candidateStart > 0 || warming !== undefined)) return 'unusable';
    const first = candidates[0];
    if (!first || !isAllowedForPlay(play, first)) return 'unusable';
    const recalled = recall(first, play);
    if (recalled.dead || !(isPreparing(first, play) || (recalled.ready && !isVideoPathBroken(recalled.ready.videoPath)))) return 'unusable';
    wentBack = true;
    console.log(`↩️ ${why}: back to the first Source, still usable [1/${maxCandidates}]: ${named(first.title)}`);
    try {
      const waited = await keep.wait(prepareFor(first));
      if (!waited.done) {
        if (!req.socket.destroyed) selfRedirect(0);
        return 'stopped';
      }
      if (!await deliver(first, waited.value)) return 'unusable';
      return 'stopped';
    } catch (error) {
      if (isClientDisconnect(error)) return 'stopped';
      console.error(`❌ Stream failed [1/${maxCandidates}] ${named(first.title)}: ${(error as Error).message}`);
      logPlayFailed(first.title, first.indexerName, error);
      failedFor(play, first);
      return 'failed';
    }
  };

  // The backups asked when no sure Source is left, before the maybes: their Sources join the list's group and this
  // hunt's order from here on, and their copies of the Releases it has no verdict on are tried. A sure first Source
  // still warming has not failed: the hunt goes back to it first, and asks only if it fails. 'stopped' when it played or
  // self-redirected, 'joined' when the order was made anew from here on, 'same' when there was nobody to ask.
  const askBackupsAt = async (i: number): Promise<'stopped' | 'joined' | 'same'> => {
    backupsAt = undefined;
    const ask = play ? backupsOf(play.sessionKey) : undefined;
    if (!ask || !regenerationGroupId || !groupForRoute(regenerationGroupId)) return 'same';
    if (i > 0 && candidates[0] && candidates[0].flow !== 'maybe' && await goBack('No sure Source left but the first, still warming') === 'stopped') return 'stopped';
    console.log(`🛟 No sure Source left [${i + 1}/${maxCandidates}]: asking the backup indexers before the maybes`);
    const waited = await keep.wait(ask());
    if (!waited.done) {
      if (!req.socket.destroyed) selfRedirect(i);
      return 'stopped';
    }
    addToRegenerationGroup(regenerationGroupId, waited.value, { backups: true });
    const group = groupForRoute(regenerationGroupId);
    if (group) candidates.splice(0, candidates.length, ...orderOf(group, candidates.slice(0, i)).order);
    console.log(`🛟 ${candidates.length - maxCandidates} Source(s) from the backup indexers joined the hunt`);
    maxCandidates = candidates.length;
    candidateOrder.splice(0, candidateOrder.length, ...orderFrom(i));
    if (candidateOrder[0] < i) console.log(`🛟 ${candidateOrder.filter(c => c < i).length} Release(s) no indexer had handed over are tried again: another indexer has a copy`);
    return 'joined';
  };

  /** Where a self-redirect from `candidateOrder[k]` takes the hunt up again: the first place of the order still to be
   *  tried, else the list's end, so that nothing is tried twice. What came back is found again by its note (`noVerdict`). */
  const resumeAt = (k: number): number => candidateOrder.slice(k).find(i => !cameBack.has(sourceKey(candidates[i]))) ?? maxCandidates;

  const firstOfHunt = candidateOrder[0];
  for (let k = 0; ; k++) {
    // The order's end: the backups may still be asked there, when the last Source is sure.
    const i = k < candidateOrder.length ? candidateOrder[k] : maxCandidates;
    if (i === backupsAt || k >= candidateOrder.length) {
      // A slower indexer's copy of a Release no indexer had handed over goes first: before the backups, the sure ones.
      const back = takeUp(comeBack(i).filter(c => i !== backupsAt || !isMaybe(c)));
      if (back.length > 0) {
        candidateOrder.splice(k--, 0, ...back);
        continue;
      }
    }
    if (i === backupsAt) {
      const asked = await askBackupsAt(i);
      if (asked === 'stopped') return;
      k = asked === 'joined' ? -1 : k - 1;
      continue;
    }
    if (k >= candidateOrder.length) break;

    // Stop processing if the client disconnected (user backed out)
    if (req.socket.destroyed) {
      console.log(`🔌 Client disconnected — stopping Regeneration at [${i + 1}/${maxCandidates}]`);
      return;
    }

    const candidate = candidates[i];
    if (!isAllowedForPlay(play, candidate)) continue;

    // Skip candidates already known to be dead.
    const remembered = recall(candidate, play);
    if (remembered.dead) {
      // Dead on its indexers only (another hunt, or an earlier press, found it so): no verdict on the Release.
      if (remembered.onIndexersOnly) walk?.noVerdict.add(sourceKey(candidate));
      if (logDeadSkips) console.log(`\u23ED\uFE0F Source memory (dead, skipped) [${i + 1}/${maxCandidates}]: ${named(candidate.title)}`);
      continue;
    }

    // Mark dead-skip logs as shown for this group so subsequent requests don't repeat
    if (logDeadSkips) deadSkipLoggedGroups.set(deadSkipKey, Date.now());

    // This request's time is up before the next Source starts: start it, so it is warming while the
    // player follows the self-redirect, which resumes at this Source (ci).
    if (keep.timeUp() && !req.socket.destroyed) {
      // An unsure odd name is not started before its lookup: the resumed request looks it up first.
      if (!isPreparing(candidate, play) && candidate.nameCheck !== 'unsure') {
        prepareFor(candidate).catch(() => {});
      }
      selfRedirect(resumeAt(k));
      return;
    }

    // An odd name still unsure is looked up before it is tried, however it is reached: the clicked entry, the walk
    // down the list after it, the Play entry's fall-through. Another title's is skipped, never grabbed.
    if (candidate.nameCheck === 'unsure' && play?.flow && play.imdbId) {
      const answer = await lookUpOdd(candidate.title, play.flow, play.imdbId, { capMs: TITLE_LOOKUP_CAP_MS });
      if (req.socket.destroyed) return;
      if (answer.verdict === 'another') {
        console.log(`\u23ED\uFE0F Skipped [${i + 1}/${maxCandidates}]: its name is another title's, "${named(answer.other)}" (${answer.service}) — ${named(candidate.title)}`);
        continue;
      }
    }

    try {
      if (i > 0) {
        console.log(`🔄 Trying backup [${i + 1}/${maxCandidates}]: ${named(candidate.title)} [${candidate.indexerName}]`);
      }

      // The first-Source switch: on a play's first request, the first Source with a next one behind it
      // (candidateOrder holds one entry when the user's mode doesn't walk on) is waited for up to
      // firstSourceSwitchMs, then the next is tried; the first keeps preparing in the stream cache.
      // Only the hunt's own first Source: not the first of the order the backups' Sources rebuilt.
      const switchMs = firstSourceSwitchMs();
      const switchAtMs = redirectCount === 0 && switchMs > 0 && i === firstOfHunt && !cameBack.has(sourceKey(candidate)) && candidateOrder.length > 1
        ? Math.max(0, switchMs - (Date.now() - streamStartTime))
        : undefined;
      const waited = await keep.wait(prepareFor(candidate), switchAtMs);
      if (!waited.done) {
        if (waited.timeUp) {
          // Still preparing when this request's time is up: a self-redirect resumes at this Source.
          if (!req.socket.destroyed) selfRedirect(resumeAt(k));
          return;
        }
        // Not a failure: leave it warming, don't mark it dead, try the next.
        console.log(`⏩ Still preparing after ${Math.round(switchMs / 1000)}s, trying next source (kept warming) [${i + 1}/${maxCandidates}]: ${named(candidate.title)}`);
        warming = i;
        continue;
      }
      const streamData = waited.value;

      if (i > 0) {
        console.log(`▶️ Backup stream loaded [${i + 1}/${maxCandidates}]: ${named(candidate.title)} [${candidate.indexerName}]`);
      }

      if (await deliver(candidate, streamData)) return;
      continue;

    } catch (error) {
      // The walk's limits held the Source back: it was not tried. Past its 30 grabs the walk ends as if the
      // list had run out; a Source of an indexer that refused is passed by.
      if (error instanceof WalkLimitError) {
        if (error.ceiling) break;
        console.log(`⏭️ Passed by [${i + 1}/${maxCandidates}] (${error.message}): ${named(candidate.title)}`);
        continue;
      }
      if (isClientDisconnect(error)) {
        shouldLogStreamRequest(candidate.title, 'disconnect');
        return;
      }

      const err = error as Error;
      console.error(`\u274C Stream failed [${i + 1}/${maxCandidates}] ${named(candidate.title)}: ${err.message}`);
      logPlayFailed(candidate.title, candidate.indexerName, err);
      failedFor(play, candidate);
    }
  }

  // In walk-on mode, every Source after the first-Source switch failed while the clicked Source is still preparing
  // (or became ready meanwhile): go back to it instead of the failure video. Wait for it in this request's time,
  // else a self-redirect resumes at it.
  if (!res.headersSent && !req.socket.destroyed && await goBack('Every later Source failed') === 'stopped') return;

  // All candidates exhausted -- serve the 3-hour failure video. The long duration
  // ensures Stremio never considers the episode "completed", so it won't mark it
  // as watched or auto-advance to the next episode. The user sees the
  // "Stream Unavailable" message and goes back to the stream list manually.
  console.error(`\u274C All ${maxCandidates} candidate(s) exhausted, serving failure video`);
  if (!res.headersSent) {
    press.didNotPlay();
      await sendFailureVideo(req, res);
  }
}
