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
import { getOrCreateStream, setPrepareFn, cleanupExpiredCache, isVideoPathBroken, markVideoPathBroken, clearVideoPathBroken, type PlaySource } from './streamCache.js';
import { recall, keyOf, sourcesOf } from './sourceMemory.js';
import { logPlayed, logPlayFailed } from '../utils/stepTiming.js';
import { playedFrom, failedFor } from './searchMemory.js';
import { pressOf, type PlayRecord, type Press } from '../status/plays.js';
import { getRegenerationGroup, watchRegenerationGroup } from './regeneration.js';
import { forgetShowings, healthySource, isWaitedOn, showingOf, sourceKey, type Showing } from './showing.js';
import { inHuntOrder } from './biomeHunt.js';
import { NEVER_PLAYS_PATH } from '../addon/playerPaths.js';
import { backupsOf } from './backupAsk.js';
import { getDeliveryLog, isPlayEntryActive } from './utils.js';
import { episodeOf, playContextOfTile, playManifestKey, sessionOfProfile, type PlayContext } from './playContext.js';
import { blockedCheckFailure, claimSession, dropSession, getSessionHunt, pressWaitsOn, sessionVideo, getSessionPromise, getSessionBackups, isHealthyCheck, leaveHunt, passByInHunt, playEntryFromCandidates, pressedInHunt, runBackendCheck, SourceOnlyCheckError, stopHunt, walkFoundNothing } from './playEntry.js';
import { resolveBaseUrl } from '../utils/urlHelpers.js';
import { hasBigHole, playsNow, preparedAgain } from './playingFile.js';
import { WALK_MAX_GRABS, type WalkLimits } from './walk.js';
import { grabIsFree, grabRelease, indexersLeft, markSourceAlone, refusedBy, ReleaseGrabError } from './releaseGrab.js';
import { linkedSource } from './streamLinks.js';
import { parseTilePayload } from './redirectHelpers.js';
import { serveVideo } from './delivery.js';
import { keepAlive } from './keepAlive.js';
import { SLOW_CLICK } from './timeoutDefaults.js';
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
const DEDUP_CACHE_TTL_MS = 600_000;      // 10 min — covers a typical play session's seeks/probes without library-check overhead; eviction mid-session self-heals via the broken-path marker + live videoPathExists gate
const LOBBY_LOG_THROTTLE_MS = 15_000; // Suppress repeat "Lobby: serving" lines for one video within this window (matches /stream hit throttle)
// Self-redirects (keepAlive.ts) carry inside the `t` envelope:
//   rc — redirect count: how many self-redirects have occurred (prevents infinite loops)
//   ci — above 0: the clicked entry has failed, or a video of this showing broke (one higher each time)

interface StreamLogState {
  requests: number;
  disconnects: number;
  lastLogAt: number;
  /** True once the first request for this title has been logged in full */
  seenFirst: boolean;
}

const streamLogState = new Map<string, StreamLogState>();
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
/** What each entry's address (the Source and its own list) was given last. A player asks that address again for a seek or
 *  after a pause, hours into a film, and must get the same film: kept while its video is prepared, not for 10 minutes. */
const givenTo = new Map<string, CachedDelivery>();
const ADDRESSES_MAX = 1000;

function cleanupRecentDeliveries(): void {
  const now = Date.now();
  for (const [key, entry] of recentDeliveries) {
    if (now - entry.timestamp > DEDUP_CACHE_TTL_MS) recentDeliveries.delete(key);
  }
}

function giveTo(address: string, delivery: CachedDelivery): void {
  givenTo.delete(address);
  givenTo.set(address, delivery);
  if (givenTo.size > ADDRESSES_MAX) givenTo.delete(givenTo.keys().next().value!);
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

/** The clicked Source is not to be tried: its name is another title's. */
class SkippedError extends Error {}

/** A Source the showing's limits hold back: not tried, so not failed and not dead. */
class WalkLimitError extends Error {
  /** True when the showing made its 30 grabs. Else the Source's indexers refused. */
  constructor(message: string, readonly ceiling: boolean) { super(message); this.name = 'WalkLimitError'; }
}

/**
 * The grab of a clicked list entry: The Play entry's Walk's grab of a Release
 * (grabRelease: its fastest indexer's NZB, another's when that fetch fails), under the showing's limits. A Release
 * every indexer of which refused earlier in the walk, or one past its 30 grabs, is not grabbed (WalkLimitError). Every
 * Source gone or bad is a Source failure (dead for every episode); a refusal skips the indexer for the rest of the walk,
 * said once, and leaves the Release alive. Returns the Source whose NZB was fetched.
 */
async function grabForWalk(release: PlaySource, walk: WalkLimits | undefined, play: PlayContext | undefined, logPrefix: string): Promise<ReleaseSource> {
  const indexers = sourcesOf(release).map(s => s.indexerName ?? '');
  if (walk && indexers.every(i => walk.skips(i))) throw new WalkLimitError(`${indexers.join(', ')} refused a grab earlier in this Walk: passed by`, false);
  // What the hunt downloaded already, or is downloading, is no download of the click's.
  const turn = !walk || grabIsFree(release, play, i => walk.skips(i)) ? 'grab' : walk.grab();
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
 * 1. The grab, under the showing's limits (`walk`)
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
  // Also under the link whose NZB this title's hunt found healthy: no second download of it.
  const healthy = healthySource(play?.sessionKey, playSource);
  const existing = await backend.findPrepared(source, { logPrefix })
    ?? (healthy && healthy.nzbUrl !== nzbUrl ? await backend.findPrepared({ ...source, nzbUrl: healthy.nzbUrl, indexerName: healthy.indexerName }, { logPrefix }) : null);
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
      const result = await runBackendCheck(backend.check, fetched, { lane: 'blocking' });
      if (!isHealthyCheck(result)) {
        console.log(`${logPrefix}❌ Play-time check: ${result.status} (${result.message}) — not handed to the Backend`);
        if (result.status !== 'blocked') throw new Error(`Play-time check could not check the Source: ${result.message}`);
        const failure = blockedCheckFailure(result);
        throw result.sourceOnly ? new SourceOnlyCheckError(failure) : failure;
      }
      console.log(`${logPrefix}✅ Play-time check: healthy (${result.message})`);
      video = await backend.prepare(fetched, { logPrefix, lane: 'blocking' });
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
/** "Survey is on. Switch it off on the Indexers page to play", at `/play/v?survey=1`. */
export const SURVEY_VIDEO_PATH = videoFile('survey_on_video.mp4');
/** "This link is too old. Go back and open the title again": made as the failure video is, 3 hours of one still. */
const OPEN_AGAIN_VIDEO_PATH = videoFile('open_title_again_video.mp4');

/**
 * Serve a video that says why nothing plays (the failure video: a 3-hour static "Stream Unavailable" screen).
 * The extreme duration ensures Stremio never considers the episode "completed"
 * so it won't mark it as watched or auto-advance to the next episode.
 */
export async function sendFailureVideo(req: Request, res: ExpressResponse, file = FAILURE_VIDEO_PATH): Promise<void> {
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

/** Forget cached deliveries and the showings no request is open for, for a Biome (after its answers change, its link is renewed, or
 *  it is deleted). */
export function clearProfileStreamState(manifestKey: string): void {
  for (const remembered of [recentDeliveries, givenTo]) {
    for (const [k, entry] of remembered) if (entry.profileKey === manifestKey) remembered.delete(k);
  }
  forgetShowings(key => sessionOfProfile(key, manifestKey));
}

/** Whether a single candidate is still allowed by the play's current Biome rules. */
const isAllowedForPlay = (play: PlayContext | undefined, candidate: RegenerationCandidate): boolean =>
  !play || inHuntOrder(play, [candidate]).length > 0;

/** What a press waits for: the clicked entry's own video, or the title's hunt's. No video: it failed, or found none. */
interface Answer { from: 'clicked' | 'hunt'; video?: StreamData; source?: RegenerationCandidate; error?: unknown }

/** How often one request begins the title's hunt again, when it was stopped meanwhile or its video is gone. */
const HUNTS_PER_REQUEST = 3;

/**
 * Wait on the title's hunt, for a press of Pulse Hunt and a clicked entry that failed or is slow: the session under way
 * or ready, else a new hunt of the list, with the showing's limits. A ready video that is gone is not played: the
 * session's library backups are, else the hunt goes on without it. `gone`: this request is over.
 */
async function waitOnHunt({ huntKey, showing, play, groupId, groupOf, gone }: {
  huntKey: string; showing: Showing; play: PlayContext | undefined; groupId: string | undefined;
  groupOf: (id: string | undefined) => RegenerationGroup | undefined; gone: () => boolean;
}): Promise<Answer> {
  const backend = getActiveBackend();
  const none: Answer = { from: 'hunt' };
  const playable = async (videoPath: string) => !isVideoPathBroken(videoPath) && !hasBigHole(videoPath) && await backend.stillPrepared(videoPath);
  for (let turn = 0; turn < HUNTS_PER_REQUEST && !gone(); turn++) {
    if (!getSessionPromise(huntKey)) {
      showing.begin();
      if (showing.nothing) return none;
      let group = groupOf(groupId);
      // The list's group expired (a player keeps a list for hours; a group lives as long as the search cache): the
      // title's list is searched again, so the press plays, not the failure video.
      if (!group?.candidates.length && relist && (!play || play.sessionKey === huntKey)) {
        console.log(`▶️ Play entry pressed after its list expired (sk=${huntKey}, fbg=${groupId}) — searching again`);
        const fresh = await relist(huntKey).catch(err => { console.error('❌ Play entry search again failed:', err); return undefined; });
        if (gone()) return none;
        if (fresh) group = groupOf(groupId = fresh);
      }
      // The new list's Ambush may have begun the hunt: the press waits on it below.
      if (!getSessionPromise(huntKey)) {
        if (!group?.candidates.length) {
          console.log(`▶️ Play entry pressed but no Regeneration group (sk=${huntKey}, fbg=${groupId})`);
          return none;
        }
        console.log(`▶️ Play entry walk began on the press [${huntKey}]`);
        // It reads the list's play context, so it looks for the episode the Ambush would have.
        const id = groupId!;
        playEntryFromCandidates(group.context, group.candidates, globalConfig.play!, undefined, [], { showing, huntKey, late: take => watchRegenerationGroup(id, take) })
          .catch(err => console.error('❌ Play entry error (on-tile-selection):', err));
      }
    }
    const session = getSessionPromise(huntKey);
    if (!session) return none; // its link was replaced, or its profile deleted
    // A press waits on it: a newer list request no longer stops it.
    claimSession(huntKey);
    let video: StreamData;
    try {
      video = await session;
    } catch (err) {
      if (walkFoundNothing(err)) { showing.nothing = true; return none; }
      continue; // stopped, as by a player that left while this one came: begun again
    }
    const hunted = getSessionHunt(huntKey);
    const title = video.sourceTitle;
    const listed = hunted?.release ?? groupOf(groupId)?.candidates.find(c => c.title === title);
    if ((!listed || isAllowedForPlay(play, listed)) && await playable(video.videoPath)) {
      return { from: 'hunt', video, source: listed };
    }
    for (const b of getSessionBackups(huntKey)?.backupStreams ?? []) {
      // As its list has it; the list gone, as the session kept it.
      const source = groupOf(groupId)?.candidates.find(c => c.nzbUrl === b.nzbUrl && c.title === b.title)
        ?? { nzbUrl: b.nzbUrl, title: b.title, indexerName: b.indexerName };
      if (!isAllowedForPlay(play, source) || !await playable(b.videoPath)) continue;
      console.log(`▶️ Play entry [${huntKey}] Primary path no longer available — Regeneration on backup: ${b.candidateIndex !== undefined ? `#${b.candidateIndex} ` : ''}${named(b.title)} [${b.indexerName}]`);
      return { from: 'hunt', video: { nzoId: '', videoPath: b.videoPath, videoSize: 0, sourceTitle: b.title }, source };
    }
    console.log(`▶️ Play entry [${huntKey}] its video can no longer be played: the hunt goes on, with the same limits`);
    if (getSessionPromise(huntKey) === session) dropSession(huntKey);
  }
  return none;
}

/** Key for Stremio request dedup: the Backend, the Biome (`manifestKey`), and the Source as the play
 *  asks for it (the Source memory's key). */
function dedupKey(backend: Backend, candidate: { nzbUrl: string; title: string }, play?: PlayContext, routeKey?: string): string {
  return `${backend.id}|${routeKey || playManifestKey(play)}|${keyOf(candidate, play)}`;
}

/** Searches a title's list again from its session key (manifest key, type, ID, season, episode) and answers its new
 *  Regeneration group's id: set by the add-on, which makes lists. None: a Play entry pressed after its list expired
 *  plays the failure video. */
export type Relist = (sessionKey: string) => Promise<string | undefined>;
let relist: Relist | undefined;
export function setRelist(fn: Relist): void {
  relist = fn;
}

/**
 * Express handler for /play/stream endpoint
 * A press of Pulse Hunt waits on the title's hunt. A clicked entry is prepared itself; when it fails, or is slow, Pulse
 * Hunt takes over (`play.clickedFails`), or, set to stop, nothing else plays.
 */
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

  const group = groupForRoute(regenerationGroupId);
  // The clicked Source, as its list holds it.
  const clicked: RegenerationCandidate | undefined = !userPick ? undefined
    : group?.candidates.find(c => c.nzbUrl === nzbUrl && c.title === title)
      ?? {
        nzbUrl, title, indexerName, isSeasonPack: isSeasonPackRequest, sources: clickedSources,
        ...(clickedIndexerLanguages ? { indexerLanguages: clickedIndexerLanguages } : {}),
        ...(clickedIndexerSubtitles ? { indexerSubtitles: clickedIndexerSubtitles } : {}),
      };

  // During Regeneration, a single stream title may generate multiple
  // self-redirect requests. shouldLogStreamRequest returns true for the
  // first request and then emits a compact summary every 30 s.
  const verbose = shouldLogStreamRequest(title, 'request');

  // rc/ci are read first from the in-`t` envelope (so they survive iOS handoff
  // truncation). safeNum guards against NaN leaking from a malformed in-`t`
  // value (parseTilePayload drops non-numbers, but defense-in-depth here).
  const safeNum = (n: number | undefined): number =>
    typeof n === 'number' && !Number.isNaN(n) && n >= 0 ? n : 0;
  const redirectCount = safeNum(tPackRc);
  const ci = safeNum(tPackCi);
  const fresh = redirectCount === 0 && ci === 0;
  // The time this request may keep the player waiting, and its self-redirect.
  const keep = keepAlive(req, redirectCount, streamStartTime);
  // The Survey is on: a press plays nothing, and leads to the video that says so. What already plays, or was pressed before, goes on;
  // an entry from a list built while Survey is on always leads to the Survey video.
  if (globalConfig.survey) {
    const fromSurveyList = group?.forSurvey === true;
    const key = clicked && dedupKey(backend, clicked, play, routeKey);
    const given = key && givenTo.get(`${key}|${regenerationGroupId ?? ''}`);
    const title = sessionKey || play?.sessionKey;
    if (fromSurveyList || (!playsNow(given ? given.streamData.videoPath : title && sessionVideo(title)) && !(title && pressWaitsOn(title)))) {
      res.redirect(302, `${resolveBaseUrl(req)}${req.baseUrl}/v?survey=1`);
      return;
    }
  }
  // The Status page's play: this request's press, the one open for its title or a new one.
  const press = pressOf({
    key: sessionKey || clicked?.nzbUrl || 'unknown',
    sessionKey: sessionKey || play?.sessionKey,
    title: play?.flow ? (play.season !== undefined && play.episode !== undefined
      ? `${play.flow.name}, S${String(play.season).padStart(2, '0')}E${String(play.episode).padStart(2, '0')}`
      : `${play.flow.name}${play.flow.year ? ` (${play.flow.year})` : ''}`) : (clicked?.title || group?.candidates[0]?.title || 'A title'),
    releases: [...(clicked ? [clicked] : []), ...(group?.candidates ?? [])].map(c => c.title),
    fresh,
    ...(routeKey ? { profileKey: routeKey } : {}),
  });
  if (!fresh) console.log(`📦 Decoded rc=${redirectCount} ci=${ci} from t-envelope`);
  // Evict expired entries once before the play
  cleanupExpiredCache();
  cleanupRecentDeliveries();

  const profileKey = routeKey || playManifestKey(play);
  const takesOver = isPlayEntryActive() && globalConfig.play?.clickedFails !== 'stop';
  const clickedKey = clicked && sourceKey(clicked);
  // A title without an ID has no session key: its clicked entry's hunt has one of its own.
  const huntKey = sessionKey || play?.sessionKey || `${profileKey}:no-id:${regenerationGroupId ?? ''}:${clickedKey ?? ''}`;
  /** The clicked entry's address: the Source in its own list, whatever its self-redirects count. */
  const address = clicked && `${dedupKey(backend, clicked, play, routeKey)}|${regenerationGroupId ?? ''}`;

  // Stremio dedup: return cached delivery for subsequent requests on the same stream: at the same address for as long as
  // its video is prepared, from another list within 10 min (after that, a press there is a new one).
  // Catches seeks, probes, and dupes without re-running library check or re-submitting NZBs.
  // Only while the clicked entry has not failed (ci 0). The cache holds the *resolved* delivery (Pulse Hunt's, when it
  // took over), so we don't gate on the clicked NZB's dead state; the cache hit is already a known-good resolution.
  if (clicked && ci === 0) {
    const key = dedupKey(backend, clicked, play, routeKey);
    const cached = givenTo.get(address!) ?? recentDeliveries.get(key);
    if (cached && (!isAllowedForPlay(play, cached.played) || (!takesOver && sourceKey(cached.played) !== sourceKey(clicked)))) {
      recentDeliveries.delete(key);
      givenTo.delete(address!);
    } else if (cached
      && !isVideoPathBroken(cached.streamData.videoPath) && !hasBigHole(cached.streamData.videoPath)
      && await backend.stillPrepared(cached.streamData.videoPath)) {
      // Serve dupes / seeks / probes using the cached videoPath — no re-prep,
      // no library check, no submission. If the file is gone we fall through
      // to a fresh prepare via the live videoPathExists gate above.
      giveTo(address!, cached);
      if (verbose) console.log(`📦 Stream dedup hit (delivered ${Math.round((Date.now() - cached.timestamp) / 1000)}s ago)`);
      // As when the clicked entry's own video arrives: an Ambush of the title ends, unless another press waits on it.
      if (!isWaitedOn(huntKey)) stopHunt(huntKey);
      logPlayedOnce(req, cached.played, cached.streamData.videoPath, press, play);
      await serveVideo(req, res, cached.streamData);
      return;
    }
  }

  // ── The showing: one hunt, one set of limits, whichever entry was pressed (showing.ts) ──
  const showing = showingOf(huntKey);
  const request = {};
  showing.opened(request, { fresh, ci, clicked: clickedKey });
  pressedInHunt(huntKey);
  const leave = () => { if (showing.closed(request)) leaveHunt(huntKey); };
  if (res.closed || req.socket.destroyed) { leave(); return; }
  res.once('close', leave);

  if (clicked && fresh) console.log(`🎯 User-pick attempt: sk=${sessionKey || 'none'}, fbg=${regenerationGroupId || 'none'}`);

  /** The clicked entry's own video, prepared (or joined) now. */
  const clickedVideo = async (source: RegenerationCandidate): Promise<StreamData> => {
    // An odd name still unsure is looked up before it is tried. Another title's is never grabbed.
    if (source.nameCheck === 'unsure' && play?.flow && play.imdbId && !recall(source, play).dead) {
      const answer = await lookUpOdd(source.title, play.flow, play.imdbId, { capMs: TITLE_LOOKUP_CAP_MS });
      if (answer.verdict === 'another') throw new SkippedError(`its name is another title's, "${named(answer.other)}" (${answer.service})`);
      if (req.socket.destroyed) throw new SkippedError('the player left');
    }
    return getOrCreateStream(source, play, { verbose, walk: showing.limits });
  };
  const askClicked = (source: RegenerationCandidate): Promise<Answer> => {
    const key = sourceKey(source);
    // Its own prepare has it: the hunt passes it by meanwhile.
    showing.leftOut.add(key);
    return clickedVideo(source).then(video => {
      showing.leftOut.delete(key);
      return { from: 'clicked' as const, video, source };
    }, (error: unknown) => {
      showing.failed = key;
      // No verdict on the Release (its indexers refused, its links were gone): the hunt may still find it a copy. An
      // indexer that refused it is one the hunt skips too, also when another showing's prepare was joined.
      if (isNoVerdict(error)) { showing.leftOut.delete(key); showing.nothing = false; }
      for (const indexer of refusedBy(error)) showing.limits.refused(indexer);
      return { from: 'clicked' as const, error };
    });
  };
  const askHunt = (): Promise<Answer> => waitOnHunt({ huntKey, showing, play, groupId: regenerationGroupId, groupOf: groupForRoute, gone: () => res.closed })
    .catch((error: unknown) => ({ from: 'hunt' as const, error }));

  /** Serve the answer's video. False, with nothing sent, when the Biome's rules changed meanwhile and leave it out. */
  const deliver = async ({ from, video, source }: Answer): Promise<boolean> => {
    if (!video) return false;
    // A disconnected player got no video, so do not remember the delivery or say it played.
    if (req.socket.destroyed) return true;
    // Re-check current Biome rules in case the screen cap was lowered while this copy was preparing.
    if (source && !isAllowedForPlay(play, source)) return false;
    const playedTitle = source?.title ?? video.sourceTitle;
    const last = showing.ended(request, source, ci);
    if (from === 'clicked' && last) stopHunt(huntKey);
    if (clicked && source) {
      // Cache delivery for Stremio request dedup (10 min TTL) — populated BEFORE delivery so concurrent probes from
      // Stremio land on the dedup path instead of triggering another prep. Under the clicked Source, and under the one
      // that plays, so that a direct click on that one is a dedup hit too.
      const entry: CachedDelivery = { streamData: video, timestamp: Date.now(), played: source, profileKey };
      recentDeliveries.set(dedupKey(backend, clicked, play, routeKey), entry);
      recentDeliveries.set(dedupKey(backend, source, play, routeKey), entry);
      giveTo(address!, entry);
    }
    if (!clicked) logLobbyServe(huntKey, video.videoPath);
    else if (showing.slow === clickedKey && showing.failed !== clickedKey) {
      // The quick check reads which of the two played.
      console.log(from === 'hunt'
        ? `⏩ Slow click: Pulse Hunt's Source was ready first and plays: ${named(playedTitle ?? '')}, in place of the clicked ${named(title)}`
        : `⏩ Slow click: the clicked one ${showing.nothing ? 'plays, as every other Source failed' : 'was ready first and plays'}: ${named(title)}`);
    } else if (from === 'hunt') console.log(`🎯 Pulse Hunt took over the clicked entry: ${named(playedTitle ?? '')}`);
    if (playedTitle) logPlayedOnce(req, source ?? { title: playedTitle }, video.videoPath, press, play);
    await serveVideo(req, res, video);
    return true;
  };

  // The clicked entry first, unless it has failed already (a self-redirect while the hunt is waited on, or its video
  // broke) or the Biome's rules leave it out; a press of Pulse Hunt, the hunt.
  let mayHunt = !clicked || takesOver;
  if (clicked && fresh) showing.begin();
  let onClicked = clicked && ci === 0 && showing.failed !== clickedKey && isAllowedForPlay(play, clicked) ? askClicked(clicked) : undefined;
  let onHunt: Promise<Answer> | undefined;
  const slowClickSeconds = globalConfig.play?.slowClickSeconds ?? SLOW_CLICK.defaultSeconds;
  const switchMs = slowClickSeconds * 1000;
  /** How long the clicked entry is waited for alone (`play.slowClickSeconds`): then Pulse Hunt's next Source is prepared
   *  beside it, and the first one ready plays. It is the one exception to the rule that the next Source is prepared only
   *  when the one being played fails; the clicked one is neither cancelled nor marked dead. */
  const aloneMs = (): number | undefined => {
    if (!onClicked || onHunt || !mayHunt || switchMs <= 0) return undefined;
    if (showing.slow === clickedKey) return 0;
    const next = getSessionPromise(huntKey) || (group && group.candidates.length > 1) || (group && backupsOf(group.context.sessionKey));
    return redirectCount === 0 && next ? Math.max(0, switchMs - (Date.now() - streamStartTime)) : undefined;
  };
  for (;;) {
    // The Biome's rules changed while it was preparing, and leave it out.
    if (onClicked && !isAllowedForPlay(play, clicked!)) onClicked = undefined;
    if (!onClicked && !onHunt) {
      if (!mayHunt) break;
      mayHunt = false;
      onHunt = askHunt();
    }
    const waited = await keep.wait(Promise.race([onClicked, onHunt].filter(p => p !== undefined)), aloneMs());
    if (req.socket.destroyed) return;
    if (!waited.done) {
      if (waited.timeUp) {
        // Still waiting when this request's time is up: a self-redirect keeps the player waiting. `ci` says that the
        // clicked entry has failed.
        showing.redirected(request);
        keep.redirect(res, clicked && !onClicked ? Math.max(ci, 1) : undefined);
        return;
      }
      // Not a failure: it goes on preparing and is not marked dead.
      if (showing.slow !== clickedKey) console.log(`⏩ Slow click, still preparing after ${slowClickSeconds} s: Pulse Hunt's next Source is prepared beside it: ${named(title)}`);
      showing.slow = clickedKey;
      // An Ambush may hold the clicked one too: it goes on without it.
      passByInHunt(huntKey, clickedKey!);
      mayHunt = false;
      onHunt = askHunt();
      continue;
    }
    const answer = waited.value;
    if (await deliver(answer)) return;
    if (answer.from === 'hunt') {
      onHunt = undefined;
      if (answer.error) console.error('❌ Waiting on the hunt failed:', answer.error);
      continue;
    }
    onClicked = undefined;
    const { error } = answer;
    if (isClientDisconnect(error)) {
      shouldLogStreamRequest(title, 'disconnect');
      return;
    }
    if (error instanceof WalkLimitError || error instanceof SkippedError) {
      console.log(`⏭️ Passed by (${error.message}): ${named(title)}`);
    } else if (error) {
      console.error(`\u274C Stream failed [1/1] ${named(title)}: ${(error as Error).message}`);
      logPlayFailed(title, clicked!.indexerName, error);
      failedFor(play, clicked!);
    }
    // Another indexer may have a copy of it that the hunt beside it passed by.
    if (isNoVerdict(error)) mayHunt = takesOver;
  }

  // Nothing to play: the 3-hour failure video. The long duration
  // ensures Stremio never considers the episode "completed", so it won't mark it
  // as watched or auto-advance to the next episode. The user sees the
  // "Stream Unavailable" message and goes back to the stream list manually.
  console.error(clicked
    ? `\u274C The clicked entry failed${takesOver ? ' and Pulse Hunt found no Source to play' : ', and nothing else is to play'}: serving failure video`
    : `▶️ Play entry: its hunt found no Source to play (sk=${huntKey}) — serving failure video`);
  showing.ended(request);
  if (!res.headersSent) {
    press.didNotPlay();
    await sendFailureVideo(req, res);
  }
}
