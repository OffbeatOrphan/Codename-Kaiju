/**
 * The Play entry: its sessions and the adapter that runs its Walk (walk.ts).
 *
 * The Walk decides; this file runs its decisions: the library pre-check (the Backend's findPrepared, no NZB download),
 * the NZB grab, the Play-time check (the Backend's own) and the hand-off to the Backend (prepare, probe), and tells the
 * Walk what each answered. It also keeps the Play entry's sessions (the promise a press of the Play entry waits on), the Ambush and
 * the claim a press makes on it. Runs only when the Backend has the playEntry capability.
 */

import { config as globalConfig } from '../config/index.js';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { replaceFile } from '../utils/replaceFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { logPrepareStart, isVideoPathBroken, clearVideoPathBroken } from './streamCache.js';
import { remember, recall, sourcesOf } from './sourceMemory.js';
import { forgetShowings, isWaitedOn, showingOf, sourceKey, type Showing } from './showing.js';
import { devSwitchOn, logPlayFailed, logStep } from '../utils/stepTiming.js';
import { grabIsFree, grabRelease, heldBack, indexersLeft, leftAfter, markSourceAlone, refusedBy, linkGone, wasHeld } from './releaseGrab.js';
import { mergeLate, placesOf, shiftPlaces } from './lateSources.js';
import { getActiveBackend, PrepareCancelledError, type Backend, type BackendSource, type WhoWaits } from '../backends/index.js';
import { isBadForEveryEpisode, LinkGoneError } from '../backends/nzbGrab.js';
import { sourceFailure, isSourceFailure, isSourceOnlyFailure, GoesLastError } from '../backends/types.js';
import { selectTimeoutMs, formatTimeoutSeconds, type TimeoutSet } from './timeoutDefaults.js';
import type { RegenerationCandidate, ReleaseSource, StreamData } from './types.js';
import type { PlayConfig } from '../types.js';
import { formatBytes } from '../parsers/metadataParsers.js';
import { hasBigHole, preparedAgain } from './playingFile.js';
import { beginPieceCheck, endPieceChecks } from './pieceCheck.js';
import { Walk, WalkLimits, WALK_MAX_GRABS, NZB_WAIT_MS, huntReleaseKey, type WalkDecision, type WalkEvent } from './walk.js';
import { isGemini } from './gemini.js';
import { biomeOf, inHuntOrder } from './biomeHunt.js';
import { episodeOf, playManifestKey, sessionOfProfile, type PlayContext } from './playContext.js';
import { linkEnded } from '../auth/endedLinks.js';
import { sureFirst, videoProof } from '../parsers/searchFlow.js';
import { lookUpOdd, TITLE_LOOKUP_CAP_MS, type NameAnswer } from '../lookups/nameLookup.js';
import { failedFor } from './searchMemory.js';
import { backupsOf } from './backupAsk.js';
import { named } from '../utils/appLog.js';

// ── Active session tracking ─────────────────────────────────────────

/** A hunt under way. `all` stops it at once, a copy being prepared too; `asking` only its downloads and checks.
 *  `passBy`: it waits for this Source (its `sourceKey`) no longer. `pressed`: a press lifted its indexers' number. */
interface HuntRun { all: AbortController; asking: AbortController; passBy?: (source: string) => void; pressed?: () => void }
const activeSessions = new Map<string, HuntRun>();

// Play-entry-vetted backup metadata for in-session serving (no TTL coupling with Regeneration groups).
export interface PlayBackupStream {
  nzbUrl: string;
  videoPath: string;
  title: string;
  indexerName: string;
  candidateIndex?: number; // 1-based position from the original ranking — surfaces in the midstream Regeneration log
}

// Session promises — lobby awaits these to get the resolved stream
interface DeferredStream {
  promise: Promise<StreamData>;
  resolve: (data: StreamData) => void;
  reject: (err: Error) => void;
  backupUrls?: Set<string>;   // NZB URLs of verified backups (for Regeneration's prioritization)
  backupStreams?: PlayBackupStream[]; // Parallel array with videoPaths — Play entry serves these directly when primary breaks
  lastVettedUrl?: string;      // Last NZB URL pulled into pool (for sequential resume point)
  resolvedData?: StreamData;   // Set on resolve so disk persistence can read settled state
  expiresAt?: number;          // Set on resolve; matches the in-memory cleanup timer
  hunt?: HuntOutcome;          // Set on resolve: where the played Source sat and what the hunt skipped above it
}

/** A showing's played Source, as its hunt played it (the indexer its grab fetched), and how many Sources above it the
 *  hunt skipped (Walk.skippedAbove: failed, or passed by): Poke the Beast says so. */
export interface HuntOutcome { source: RegenerationCandidate; skipped: number; /** The Release as the list has it. */ release: RegenerationCandidate }
const sessionPromises = new Map<string, DeferredStream>();
const cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

// Resolved sessions outlive the addon process via disk persistence so that
// a player reconnecting to /stream/play-entry?t=<envelope-with-sk>
// after an addon restart still finds its session and gets a 302 to
// /v?path=…. Mirrors the Source memory's (sourceMemory.ts: loaded at start,
// saved on every change).
const SESSION_TTL_MS = 2 * 60 * 60 * 1000 + 30_000;
const PLAY_SESSIONS_FILE = path.join(__dirname, '..', '..', 'config', 'play-sessions.json');
const PLAY_SESSIONS_SCHEMA_VERSION = 1;

interface SerializedSession {
  version: number;
  sessionKey: string;
  streamData: StreamData;
  backupStreams: PlayBackupStream[];
  backupUrls: string[];
  lastVettedUrl?: string;
  expiresAt: number;
}

function loadSessionsFromDisk(): void {
  const now = Date.now();
  try {
    const raw = JSON.parse(fs.readFileSync(PLAY_SESSIONS_FILE, 'utf-8')) as SerializedSession[];
    for (const entry of raw) {
      if (entry.version !== PLAY_SESSIONS_SCHEMA_VERSION) {
        console.warn(`⚠️  Discarding Play entry session (schema v${entry.version} != v${PLAY_SESSIONS_SCHEMA_VERSION})`);
        continue;
      }
      if (entry.expiresAt > now) {
        const promise = Promise.resolve(entry.streamData);
        promise.catch(() => {});
        const deferred: DeferredStream = {
          promise,
          resolve: () => {},
          reject: () => {},
          backupUrls: new Set(entry.backupUrls ?? []),
          backupStreams: entry.backupStreams ?? [],
          lastVettedUrl: entry.lastVettedUrl,
          resolvedData: entry.streamData,
          expiresAt: entry.expiresAt,
        };
        sessionPromises.set(entry.sessionKey, deferred);
        const ms = entry.expiresAt - now;
        cleanupTimers.set(entry.sessionKey, setTimeout(() => {
          sessionPromises.delete(entry.sessionKey);
          cleanupTimers.delete(entry.sessionKey);
          endPieceChecks(key => key === entry.sessionKey);
          saveSessionsToDisk();
        }, ms));
      }
    }
    if (sessionPromises.size) console.log(`💾 Loaded ${sessionPromises.size} Play entry session(s) from disk`);
  } catch {}
}

function saveSessionsToDisk(): void {
  const data: SerializedSession[] = [];
  const now = Date.now();
  for (const [key, d] of sessionPromises) {
    if (d.resolvedData && d.expiresAt && d.expiresAt > now) {
      data.push({
        version: PLAY_SESSIONS_SCHEMA_VERSION,
        sessionKey: key,
        streamData: d.resolvedData,
        backupStreams: d.backupStreams ?? [],
        backupUrls: [...(d.backupUrls ?? [])],
        lastVettedUrl: d.lastVettedUrl,
        expiresAt: d.expiresAt,
      });
    }
  }
  try {
    fs.mkdirSync(path.dirname(PLAY_SESSIONS_FILE), { recursive: true });
    replaceFile(PLAY_SESSIONS_FILE, JSON.stringify(data, null, 2), 0o600);
  } catch {}
}

loadSessionsFromDisk();

/** Get the session promise for a session key (used by stream handler lobby). */
export function getSessionPromise(sessionKey: string): Promise<StreamData> | null {
  return sessionPromises.get(sessionKey)?.promise ?? null;
}

/** Get backup URLs, vetted streams, and last vetted URL for a session key. Used by the
 *  Regeneration (backupUrls prioritization) and the Play entry gate (backupStreams direct serve). */
export function getSessionBackups(sessionKey: string): { backupUrls: Set<string>; backupStreams: PlayBackupStream[]; lastVettedUrl?: string } | null {
  const deferred = sessionPromises.get(sessionKey);
  if (!deferred?.backupUrls?.size && !deferred?.backupStreams?.length) return null;
  return {
    backupUrls: deferred.backupUrls ?? new Set<string>(),
    backupStreams: deferred.backupStreams ?? [],
    lastVettedUrl: deferred.lastVettedUrl,
  };
}

/** The played Source of a session's hunt and what it skipped (HuntOutcome), once its video arrived. */
export function getSessionHunt(sessionKey: string): HuntOutcome | undefined {
  return sessionPromises.get(sessionKey)?.hunt;
}

/** Drop all resolved (non-in-flight) sessions. Wired into clearSearchCache so
 *  "start fresh" honors user intent — cached resolutions disappear with the
 *  underlying searches. In-flight sessions are skipped so someone currently
 *  mid-playback finishes their resolution. */
export function clearResolvedSessions(): void {
  let cleared = 0;
  for (const sessionKey of [...sessionPromises.keys()]) {
    if (activeSessions.has(sessionKey)) continue;
    const timer = cleanupTimers.get(sessionKey);
    if (timer) {
      clearTimeout(timer);
      cleanupTimers.delete(sessionKey);
    }
    sessionPromises.delete(sessionKey);
    cleared++;
  }
  endPieceChecks(key => !sessionPromises.has(key));
  forgetShowings(key => !activeSessions.has(key));
  if (cleared > 0) {
    console.log(`🧹 Cleared ${cleared} resolved Play entry session(s)`);
    saveSessionsToDisk();
  }
}

/** Cancel all running Play entry sessions (used by tests to reset active hunts). */
export function cancelAllPlayEntryWalks(): void {
  const activeCount = activeSessions.size;
  if (activeCount > 0) {
    console.warn(`▶️ Cancelling ${activeCount} active Play entry session(s)`);
  }
  for (const [, run] of activeSessions) {
    run.all.abort();
  }
  activeSessions.clear();
  endPieceChecks(() => true);
  forgetShowings();
  for (const [, timer] of cleanupTimers) {
    clearTimeout(timer);
  }
  cleanupTimers.clear();
  // Reject pending deferreds so awaiting lobbies wake. DO NOT delete from
  // sessionPromises — resolved entries are cached primary streams; deleting
  // them severs in-flight playback for clients still polling the lobby URL.
  // The per-session cleanup setTimeout in playEntryFromCandidates is
  // the sole deletion path. Rejecting an already-resolved promise is a no-op.
  for (const [, deferred] of sessionPromises) {
    deferred.reject(new Error('Play entry cancelled'));
  }
}

// ── Ambush ───────────────────────────────────────────────

/** Sessions a press of the Play entry is waiting on, or played: claimed. Emptied as each session ends. */
const claimedSessions = new Set<string>();
/** Aborted at the press: what a Head start has under way is raised, and what comes after it is asked for as a viewer's. */
const presses = new Map<string, AbortController>();

/**
 * A Walk ends when a Player on the same Device profile (`manifestKey`) asks for another title's list. Called as the
 * list request arrives, before its search, so the new title's search and Ambush have the connections to
 * themselves: an unclaimed Ambush is stopped, and so is a play's Walk once its video has arrived (its leftover
 * grabs and checks). A press still waiting for its video keeps its Walk; a video already playing goes on (its
 * session stays). Another profile's Walks go on: a list on one screen never slows another's.
 */
export function listAsked(manifestKey: string, sessionKey: string): void {
  endPieceChecks(key => key !== sessionKey && sessionOfProfile(key, manifestKey));
  for (const [key, run] of activeSessions) {
    if (key === sessionKey || !sessionOfProfile(key, manifestKey)) continue;
    const played = sessionPromises.get(key)?.resolvedData !== undefined;
    if (!claimedSessions.has(key)) {
      console.log(`▶️ Play entry [${key}] Ambush stopped: a newer list request [${sessionKey}] has it`);
    } else if (played) {
      console.log(`▶️ Play entry [${key}] Walk stopped: its video arrived and a newer list request [${sessionKey}] came`);
    } else continue;
    run.all.abort();
  }
}

/** The Survey goes on: every Ambush nobody pressed ends, and so do the leftover downloads and checks of what plays. */
export function stopUnpressed(): void {
  endPieceChecks(() => true);
  for (const [key, run] of activeSessions) {
    if (claimedSessions.has(key) && sessionPromises.get(key)?.resolvedData === undefined) continue;
    console.log(`▶️ Play entry [${key}] stopped: Survey is on`);
    run.all.abort();
  }
}

/** The video a title's session plays, once it arrived. */
export const sessionVideo = (sessionKey: string): string | undefined => sessionPromises.get(sessionKey)?.resolvedData?.videoPath;

/** A press waits for this title's video: of Pulse Hunt, or of a list entry, which the hunt may still take over. */
export const pressWaitsOn = (sessionKey: string): boolean =>
  isWaitedOn(sessionKey) || (claimedSessions.has(sessionKey) && sessionPromises.get(sessionKey)?.resolvedData === undefined);

/** A clicked entry's video arrived: the title's hunt starts nothing more, and what it learned is kept (its ready
 *  Source, its dead marks, what its checks found healthy). */
export function stopHunt(sessionKey: string): void {
  const run = activeSessions.get(sessionKey);
  if (!run || run.all.signal.aborted) return;
  console.log(`▶️ Play entry [${sessionKey}] hunt stopped: the clicked entry's video arrived`);
  run.all.abort();
}

/** The clicked Source is slow: a hunt under way that holds it too waits for it no longer, and plays its next one. */
export function passByInHunt(sessionKey: string, source: string): void {
  activeSessions.get(sessionKey)?.passBy?.(source);
}

/** A press of the title came (its showing's limits are lifted already): an Ambush under way goes on with the Releases
 *  that waited for it. */
export function pressedInHunt(sessionKey: string): void {
  activeSessions.get(sessionKey)?.pressed?.();
}

/** The player left: the title's hunt stops its downloads and checks. A copy being prepared finishes, ready for the
 *  next showing. */
export function leaveHunt(sessionKey: string): void {
  const run = activeSessions.get(sessionKey);
  if (!run || run.asking.signal.aborted) return;
  console.log(`▶️ Play entry [${sessionKey}] hunt stopped: the player left`);
  run.asking.abort();
}

/** Forget a session whose video can no longer be played, its leftover downloads and checks stopped: the next wait on
 *  the title's hunt begins one. */
export function dropSession(sessionKey: string): void {
  activeSessions.get(sessionKey)?.all.abort();
  activeSessions.delete(sessionKey);
  claimedSessions.delete(sessionKey);
  presses.delete(sessionKey);
  const timer = cleanupTimers.get(sessionKey);
  if (timer) clearTimeout(timer);
  cleanupTimers.delete(sessionKey);
  sessionPromises.delete(sessionKey);
  endPieceChecks(key => key === sessionKey);
  saveSessionsToDisk();
}

/** A replaced link's Play entry sessions end: running ones are stopped, and every one of that profile (played or not) is
 *  forgotten, so nothing is served from them under the old key. */
export function endProfileSessions(manifestKey: string): void {
  for (const [key, run] of activeSessions) if (sessionOfProfile(key, manifestKey)) run.all.abort();
  endPieceChecks(key => sessionOfProfile(key, manifestKey));
  for (const key of [...sessionPromises.keys()]) {
    if (!sessionOfProfile(key, manifestKey)) continue;
    sessionPromises.get(key)?.reject(new Error('Play entry cancelled'));
    const timer = cleanupTimers.get(key);
    if (timer) clearTimeout(timer);
    cleanupTimers.delete(key);
    sessionPromises.delete(key);
    activeSessions.delete(key);
    claimedSessions.delete(key);
    presses.delete(key);
  }
  forgetShowings(key => sessionOfProfile(key, manifestKey));
  saveSessionsToDisk();
}

/** Whether a session's link was replaced or its profile deleted since it was asked for (a list whose search was still
 *  out, a press that searched its title again): no hunt begins for it, and nothing is fetched or prepared. */
function noHuntFor(play: PlayContext): boolean {
  if (!linkEnded(playManifestKey(play))) return false;
  console.log(`▶️ Play entry [${play.sessionKey}] no hunt: its link was replaced, or its profile deleted`);
  return true;
}

/** Has every piece of the session's video checked: it is the one that would play. */
function checkPieces(sessionKey: string, { resolvedData, hunt }: DeferredStream): void {
  if (!resolvedData?.videoPath || hasBigHole(resolvedData.videoPath)) return;
  beginPieceCheck(sessionKey, resolvedData.videoPath, { title: resolvedData.sourceTitle ?? '', indexer: hunt?.source.indexerName });
}

/**
 * Ambush: a title's stream list was asked for, so the Play entry's check and prepare begin now in the
 * background (listAsked has stopped the one before). A title whose Play entry already runs or is done keeps that
 * session (a press joins it). `more`: the whole list's candidates, when a slower indexer is still to answer;
 * its new ones join the Walk when they come. `looks`: those that had come at each look just after the list.
 */
export function headStart(play: PlayContext, candidates: RegenerationCandidate[], settings: PlayConfig, more?: Promise<RegenerationCandidate[]>, looks?: Promise<RegenerationCandidate[]>[]): void {
  if (globalConfig.survey) return;
  const has = sessionPromises.get(play.sessionKey);
  // Its video is still the one that would play: the check of its pieces, ended by another title's list, goes on.
  if (has?.resolvedData) checkPieces(play.sessionKey, has);
  if ((candidates.length === 0 && !more) || has) return;
  if (noHuntFor(play)) return;
  console.log(`▶️ Play entry [${play.sessionKey}] Ambush: checking its Sources before a press${more ? ' (more to come from a slower indexer)' : ''}`);
  const showing = showingOf(play.sessionKey);
  showing.ambushed();
  playEntryFromCandidates(play, candidates, settings, more, looks, { showing })
    .catch(err => console.error('❌ Play entry error (Ambush):', err));
}

/** A press of the Play entry waits on this title's session: from now on it is a play, which no newer list request stops
 *  until its video has arrived (listAsked). */
export function claimSession(sessionKey: string): void {
  if (!activeSessions.has(sessionKey) || claimedSessions.has(sessionKey)) return;
  console.log(`▶️ Play entry [${sessionKey}] pressed: a play now, no newer list request stops it`);
  claimedSessions.add(sessionKey);
  presses.get(sessionKey)?.abort();
}


// ── Helpers ──────────────────────────────────────────────────────────

/** Limit concurrency for a batch of async tasks. */
async function runWithConcurrency<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = [];
  const running = new Set<Promise<void>>();
  for (const task of tasks) {
    const p = task().then(r => { results.push(r); });
    running.add(p);
    p.finally(() => running.delete(p));
    if (running.size >= limit) await Promise.race(running);
  }
  await Promise.all(running);
  return results;
}

/** A Walk that ended with no Source to play (the list ran out or the Walk hit its grabs): a press of the Play entry shows the failure video. */
export function walkFoundNothing(err: unknown): boolean {
  return (err as { walkEnded?: boolean } | null)?.walkEnded === true;
}
const nothingToPlay = (message: string) => Object.assign(new Error(message), { walkEnded: true });

/** Result of a Play-time check, which the Backend makes on its own connections. */
export interface BackendCheckResult {
  status: string;
  message: string;
  playable: boolean;
  videoName?: string;
  videoLength?: number;
  episodeOnly?: boolean;
  sourceOnly?: boolean;
  containerType?: string;
}

/** True for a Play-time check status that may be handed to the Backend. */
export function isHealthyCheck(result: { status: string }): boolean {
  return result.status === 'verified' || result.status === 'verified_stored' || result.status === 'verified_archive';
}

/** The Source failure of a check that blocked: for one episode when the check says so. */
export function blockedCheckFailure(result: { message: string; episodeOnly?: boolean }): ReturnType<typeof sourceFailure> {
  return Object.assign(sourceFailure(`Play-time check: ${result.message}`, false, result.episodeOnly === true), { everyEpisode: result.episodeOnly !== true });
}

/** A clicked Source's check blocked this indexer's NZB alone: its Release's other Sources may still play. */
export class SourceOnlyCheckError extends Error {
  constructor(readonly failure: ReturnType<typeof sourceFailure>) {
    super(failure.message);
    this.name = 'SourceOnlyError';
  }
}

/** Run the Backend's own Play-time check (`Backend.check`) and emit its `play_check` step line. A Backend with none can
 *  check nothing: the answer is an error, so no Source is handed over unchecked. A stopped check throws, with no line. */
export async function runBackendCheck(
  check: Backend['check'],
  source: BackendSource,
  who: WhoWaits,
  stop?: AbortSignal,
): Promise<BackendCheckResult> {
  const t0 = Date.now();
  let result: BackendCheckResult;
  let numbers: Record<string, unknown> = {};
  try {
    if (!check) throw new Error('the Backend makes no Play-time check: a Source is checked before it is played');
    const found = await check(source, { ...who, stop });
    numbers = found.numbers;
    result = {
      status: found.inArchive ? 'verified_stored' : 'verified',
      message: 'the Yamata Reactor has it ready',
      playable: true,
      videoName: found.name,
      ...(found.durationSec !== undefined ? { videoLength: found.durationSec } : {}),
    };
  } catch (err) {
    if (stop?.aborted && !isSourceFailure(err)) throw err;
    const { message, isEpisodeSpecific } = err as Error & { isEpisodeSpecific?: boolean };
    result = isSourceFailure(err)
      ? {
        status: 'blocked',
        message,
        playable: false,
        ...(isEpisodeSpecific ? { episodeOnly: true } : {}),
        ...(isSourceOnlyFailure(err) || err instanceof LinkGoneError ? { sourceOnly: true } : {}),
      }
      : { status: 'error', message, playable: false };
  }
  const video = devSwitchOn() && result.videoName ? { video: result.videoName } : {};
  logStep({ step: 'play_check', source: source.indexerName, title: source.title, ok: isHealthyCheck(result), status: result.status, ...numbers, ...video, ms: Date.now() - t0 });
  return result;
}

// ── The adapter: runs the Play entry's Walk (walk.ts) against the NZB grab, the Play-time check and the Backend ──

/** What the adapter holds for one Source of the Walk: the Backend's job, what the check and the prepare found. */
interface SourceRun {
  /** The Release's Source whose NZB the grab fetched: the one checked and handed to the Backend. */
  source?: ReleaseSource;
  cancelled?: boolean;
  containerType?: string;
  grabError?: Error;
  /** How many Sources the Release had when last grabbed: a late copy that joins it after makes more. */
  grabbedOf?: number;
  video?: StreamData;
  prepareError?: Error;
  /** Why the check blocked it: its dead mark's words. */
  checkError?: ReturnType<typeof sourceFailure>;
  /** The name lookup in the hunt: `lookedUp`, its odd name was looked up before its grab; `namedSure`, the lookup
   *  made it sure; `skipped`, its name is another title's, so it is never grabbed. */
  lookedUp?: boolean;
  namedSure?: boolean;
  skipped?: boolean;
}


/**
 * The Play entry's Walk for a play (its play context): the Ambush's, or a press's that walks on its own. `more`: the
 * whole list's candidates, when the list went out before a slower indexer answered. Until it comes the Walk is
 * open; then the candidates it does not hold join it, the sure ones after what it reached, each in the whole list's
 * order and before the maybes it has not, the maybes after those, the unsure odd names last; a candidate it holds takes the late one's fields but its mark (a Release with its late
 * Sources). The late ones get no library pre-check.
 * A late sure Source the viewer's sort puts first does not start the Walk again: played side by side on 9 titles, that
 * made the median start 7.8 s instead of 1.6 s, for the same resolution each time.
 * `showing`: what the hunt shares with the presses of its showing (none: a hunt of its own). `huntKey`: its session's
 * key, when the title has none (no ID). `late`: hears of the copies that join the list's group while a press hunts.
 */
export async function playEntryFromCandidates(
  play: PlayContext,
  candidates: RegenerationCandidate[],
  settings: PlayConfig,
  more?: Promise<RegenerationCandidate[]>,
  looks: Promise<RegenerationCandidate[]>[] = [],
  { showing, huntKey, late }: { showing?: Showing; huntKey?: string; late?: (take: (whole: RegenerationCandidate[]) => void) => () => void } = {},
): Promise<void> {
  const { type: contentType, episodesInSeason } = play;
  const sessionKey = huntKey ?? play.sessionKey;
  if (activeSessions.has(sessionKey) || noHuntFor(play)) return;
  const { filePattern } = episodeOf(play);

  const controller = new AbortController();
  // Aborted with it, or alone when the player left: the grabs, the name lookups and the checks end.
  const asking = new AbortController();
  controller.signal.addEventListener('abort', () => asking.abort(), { once: true });
  const own: HuntRun = { all: controller, asking };
  activeSessions.set(sessionKey, own);
  const press = new AbortController();
  presses.set(sessionKey, press);
  // Nobody waits for the hunt until its press (claimSession), also when a press began it: that claims it at once.
  const who: WhoWaits = { lane: 'background', pressed: press.signal };
  const backend = getActiveBackend();

  // Create deferred promise — lobby awaits this to get the resolved stream
  let sessionResolveRaw!: (data: StreamData) => void;
  let sessionReject!: (err: Error) => void;
  const sessionPromise = new Promise<StreamData>((res, rej) => { sessionResolveRaw = res; sessionReject = rej; });
  sessionPromise.catch(() => {});
  const deferred: DeferredStream = { promise: sessionPromise, resolve: sessionResolveRaw, reject: sessionReject, backupUrls: new Set(), backupStreams: [] };
  // Wrap resolve to stamp the persistable fields and write to disk so the
  // session survives an addon restart.
  // The played Source's release name rides along, so a press can name what it plays (its `played` step line).
  const sessionResolve = (video: StreamData, sourceTitle: string) => {
    const data = { ...video, sourceTitle };
    deferred.resolvedData = data;
    deferred.expiresAt = Date.now() + SESSION_TTL_MS;
    sessionResolveRaw(data);
    saveSessionsToDisk();
  };
  deferred.resolve = data => sessionResolve(data, data.sourceTitle ?? '');
  sessionPromises.set(sessionKey, deferred);

  const tag = `▶️ Play entry [${sessionKey}]`;
  // Aborted when the hunt ends, played or not: every Play-time check still under way ends with it.
  const checks = new AbortController();
  let unwatch: (() => void) | undefined;

  try {
    // The Biome's answers as they are now (a list made before they changed is hunted by them too).
    const biome = biomeOf(play);
    // Search Flow: the sure Sources are tried first, then the maybe ones.
    const list = sureFirst(inHuntOrder(play, candidates));
    // The backups the list's search did not need: asked once no sure Source is left, by whichever hunt of the
    // showing gets there first. After an answer, those still left.
    let backups = backupsOf(play.sessionKey);
    if (list.length === 0 && !more && !backups) {
      console.log(`${tag} No eligible candidates`);
      return;
    }

    const pipelineStart = Date.now();
    const seconds = () => ((Date.now() - pipelineStart) / 1000).toFixed(1);
    const activeSet: TimeoutSet = settings.waitTimes;
    console.log(`${tag} Starting — ${list.length} candidate(s), pool size ${settings.candidateCount}, sure first then list order, wait times: (movies=${formatTimeoutSeconds(activeSet.movies)}, tv=${formatTimeoutSeconds(activeSet.tv)}, pack=${formatTimeoutSeconds(activeSet.seasonPack)})`);

    // Passed by: remembered dead, or left out of this showing (the clicked Source, one whose video broke).
    const isOut = (c: RegenerationCandidate): boolean => recall(c, play).dead !== undefined || showing?.leftOut.has(sourceKey(c)) === true;
    // Library hits: the Sources the Backend already holds (no NZB download needed), under the Release's first link or
    // the one a check of this showing found healthy. Not a video that broke while it played.
    const held = async (candidate: RegenerationCandidate, index: number, nzbUrl: string): Promise<StreamData | null> => {
      const data = await backend.findPrepared(
        { nzbUrl, title: candidate.title, contentType, episodePattern: filePattern, episodesInSeason },
        { logPrefix: `${tag} [lib #${index + 1}] `, quiet: true },
      ).catch(() => null);
      return data && !isVideoPathBroken(data.videoPath) && !hasBigHole(data.videoPath) ? data : null;
    };
    const runs = new Map<number, SourceRun>();
    const libraryTasks = list.flatMap((candidate, index) => isOut(candidate) ? [] : [async () => {
      const first = await held(candidate, index, candidate.nzbUrl);
      const healthy = first ? undefined : showing?.healthy.get(sourceKey(candidate));
      const data = healthy && healthy.nzbUrl !== candidate.nzbUrl ? await held(candidate, index, healthy.nzbUrl) : first;
      if (data && healthy) runs.set(index, { source: healthy });
      return { index, data };
    }]);
    const hits = new Map<number, StreamData>();
    for (const r of await runWithConcurrency(libraryTasks, 4)) if (r.data) hits.set(r.index, r.data);
    if (asking.signal.aborted) return;

    const limits = showing?.limits ?? new WalkLimits();
    const skips = (indexer: string) => limits.skips(indexer);
    const walk = new Walk({
      size: list.length,
      inFlight: Math.max(1, settings.candidateCount),
      isDead: index => isOut(list[index]),
      grabIsFree: index => grabIsFree(list[index], play, skips, limits),
      isHeld: index => heldBack(list[index], play, skips, limits),
      indexersOf: index => sourcesOf(list[index]).map(s => s.indexerName ?? ''),
      releaseKey: index => huntReleaseKey(list[index].title),
      hits: new Map([...hits].map(([index, data]) => [index, data.videoPath])),
      open: more !== undefined,
      isMaybe: index => list[index].flow === 'maybe',
      isUnsureName: index => list[index].nameCheck === 'unsure',
      isGemini: (ready, above) => isGemini(list[ready], list[above], biome),
      isListedLast: index => list[index].listedLast === true,
      backups: backups !== undefined,
      limits,
      ...(play.length ? { length: play.length } : {}),
    });
    const runOf = (index: number): SourceRun => { let r = runs.get(index); if (!r) runs.set(index, r = {}); return r; };
    const name = (index: number) => `#${index + 1} ${list[index].title}`;
    // The Source a Release plays from: the one its grab fetched, or its first (a library hit needs no grab).
    const played = (index: number): RegenerationCandidate => {
      const c = list[index];
      const s = runs.get(index)?.source;
      return s ? { ...c, nzbUrl: s.nzbUrl, indexerName: s.indexerName } : c;
    };

    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const post = (event: WalkEvent) => {
      for (const d of walk.on(event)) run(d);
      if (walk.done) finish();
    };

    // The Play-time check of a grabbed Source, until the hunt ends.
    const check = (index: number): void => {
      // The check reads the file the Backend is told to play: the episode selector it is sent.
      const source = { ...played(index), episodePattern: filePattern, isSeasonPack: list[index].isSeasonPack, episodesInSeason };
      runBackendCheck(backend.check, source, who, checks.signal)
        .then(result => {
          runOf(index).containerType = result.containerType;
          if (result.status === 'blocked') runOf(index).checkError = blockedCheckFailure(result);
          // Search Flow's extra proof: a maybe whose NZB's video file fits the title is sure from now on. Its
          // list's Source is marked (a later Walk of the list, the played line), and this Walk hands it over as sure, in
          // its list place.
          const proved = play.flow ? videoProof(list[index], result.videoName, play.flow) : undefined;
          if (proved) {
            Object.assign(list[index], { flow: proved.flow, flowWhy: proved.flowWhy, proof: proved.proof });
            delete list[index].nameCheck; // an odd name proved so is sure from then on, not looked up again
            console.log(`${tag} ✔️ #${index + 1} sure by extra proof: ${named(proved.flowWhy)}`);
          }
          if (!isHealthyCheck(result)) console.log(`${tag} ❌ #${index + 1} not healthy (${result.message}) — ${named(list[index].title)}`);
          // This indexer's NZB alone is at fault: its Source is marked dead here, and the Walk grabs the Release from
          // another indexer when one is left.
          let alone: { left?: string[] } = {};
          if (result.sourceOnly) {
            const left = markSourceAlone(list[index], played(index), play, blockedCheckFailure(result));
            if (left.length === 0) failedFor(play, list[index]);
            else console.log(`${tag} ↪️ #${index + 1} ${played(index).indexerName}'s NZB is at fault alone: the Release's other Sources are kept`);
            alone = { left };
          }
          if (isHealthyCheck(result)) showing?.healthy.set(sourceKey(list[index]), played(index));
          const sure = proved || runOf(index).namedSure;
          const length = result.videoLength !== undefined ? { length: result.videoLength } : {};
          post({ type: 'checked', index, verdict: isHealthyCheck(result) ? 'healthy' : result.status === 'blocked' ? 'blocked' : 'error', episodeOnly: result.episodeOnly === true, ...(sure ? { sure: true } : {}), ...length, ...alone });
        }, () => post({ type: 'checked', index, verdict: 'error' }));
    };

    // The Backend prepare: submit (the grab's NZB), wait for the job, find the video, probe its first byte.
    const prepare = async (index: number): Promise<void> => {
      const c = played(index);
      const r = runOf(index);
      const logPrefix = `${tag} [prepare #${index + 1}] `;
      const source = { nzbUrl: c.nzbUrl, title: c.title, contentType, episodePattern: filePattern, episodesInSeason, isSeasonPack: c.isSeasonPack, indexerName: c.indexerName };
      const options = {
        ...who,
        logPrefix,
        timeoutMs: selectTimeoutMs(activeSet, contentType, c.isSeasonPack === true),
        pollIntervalMs: 250,
        isCancelled: () => r.cancelled === true,
        stop: controller.signal,
        // A Scrambled RAR set's length, read after Unscramble: one clearly too short is given back and goes last.
        goesLast: (length: number) => walk.goesLast(index, length),
      };
      try {
        logPrepareStart(logPrefix, c.title);
        const video = await backend.prepare(source, options);
        if (r.cancelled) return;
        await backend.probe(video, { logPrefix, title: c.title, source: c.indexerName });
        preparedAgain(video.videoPath);
        clearVideoPathBroken(video.videoPath);
        if (r.cancelled) return;
        remember({ source: { ...c, sources: undefined }, play, ready: video });
        r.video = video;
        console.log(`${logPrefix}✅ Stream ready: ${named(c.title)}`);
        post({ type: 'prepared', index, videoPath: video.videoPath });
      } catch (err) {
        // A Source that fails for its own reason after the hunt was stopped is still marked.
        if (err instanceof PrepareCancelledError || (r.cancelled && !isSourceFailure(err))) return;
        if (err instanceof GoesLastError) {
          // Nothing was uploaded and nothing failed: the hunt puts it last (its `last` line says beside what).
          post({ type: 'tooShort', index, length: err.length });
          return;
        }
        r.prepareError = err as Error;
        console.log(`${logPrefix}❌ Failed: ${(err as Error).message}`);
        console.log(`${tag} ❌ Prepare failed for ${named(name(index))}`);
        logPlayFailed(c.title, c.indexerName, err);
        // The NZB was asked for again, and this indexer's link is gone by now: its Source alone is dead.
        const left = err instanceof LinkGoneError ? markSourceAlone(list[index], c, play, err) : undefined;
        if (!left?.length) failedFor(play, c);
        post({ type: 'prepareFailed', index, badSource: isSourceFailure(err), ...(left ? { left } : {}) });
      }
    };

    // The name lookup in the hunt: every odd name still unsure is looked up before its grab, in either setting
    // (at play its first lookup; before the list, an answer that came after the list's 2 s). Each lookup starts when the
    // hunt does, or when its Source joins it, and has its own TITLE_LOOKUP_CAP_MS. Another title's: skipped, never
    // grabbed and not marked dead; one a service gives for the title: sure from now on; else unsure, grabbed, last.
    const lookups = new Map<RegenerationCandidate, Promise<NameAnswer>>();
    const lookUpIn = (c: RegenerationCandidate): Promise<NameAnswer> | undefined => {
      if (c.nameCheck !== 'unsure' || !play.flow || !play.imdbId) return undefined;
      let p = lookups.get(c);
      if (!p) lookups.set(c, p = lookUpOdd(c.title, play.flow, play.imdbId, { capMs: TITLE_LOOKUP_CAP_MS }));
      return p;
    };
    for (const c of list) lookUpIn(c);
    const lookUpAtGrab = async (index: number): Promise<void> => {
      const c = list[index];
      const answer = await (lookUpIn(c) ?? Promise.resolve<NameAnswer>({ verdict: 'unsure' }));
      if (asking.signal.aborted) return;
      if (answer.verdict === 'another') {
        runOf(index).skipped = true;
        console.log(`${tag} ⏭️ ${named(name(index))} skipped: its name is another title's, "${named(answer.other)}" (${answer.service})`);
        post({ type: 'grabFailed', index, badSource: false, refused: [] });
        return;
      }
      if (answer.verdict === 'asked') {
        const why = `${answer.service} gives its name, "${answer.name}", for the title`;
        Object.assign(c, { flow: 'sure', proof: 'name lookup', flowWhy: `${why}; by its name alone: ${c.flowWhy ?? ''}` });
        delete c.nameCheck;
        runOf(index).namedSure = true;
        console.log(`${tag} ✔️ #${index + 1} sure by the name lookup: ${named(why)}`);
        post({ type: 'madeSure', index });
        return;
      }
      console.log(`${tag} ❔ ${named(name(index))}: its name stays unsure (no lookup placed it), tried last`);
    };

    const run = (d: WalkDecision): void => {
      switch (d.type) {
        case 'grab': {
          const c = list[d.index];
          if (c.nameCheck === 'unsure' && !runOf(d.index).lookedUp && lookUpIn(c)) {
            runOf(d.index).lookedUp = true;
            void lookUpAtGrab(d.index).then(() => { if (!asking.signal.aborted && !runOf(d.index).skipped) run(d); });
            return;
          }
          deferred.lastVettedUrl = c.nzbUrl;
          runOf(d.index).grabbedOf = sourcesOf(c).length;
          // Asked for: a ready Source below it waits this long for its NZB.
          const slow = setTimeout(() => post({ type: 'slow', index: d.index }), NZB_WAIT_MS);
          // A stop cuts the grab off: its answer is not wanted, so it is no failed grab. The Release's NZB comes
          // from its fastest indexer, or another's when that fetch fails.
          grabRelease(c, { play, skips, beforePress: limits, logPrefix: `${tag} [grab #${d.index + 1}] `, stop: asking.signal, asker: { what: 'ambush', pressed: press.signal } })
            .finally(() => clearTimeout(slow))
            .then(({ source, refused }) => {
              runOf(d.index).source = source;
              post({ type: 'grabbed', index: d.index, refused });
            }, (err: Error) => {
              if (asking.signal.aborted && !isSourceFailure(err)) return;
              runOf(d.index).grabError = err;
              const held = wasHeld(err); // no indexer was asked: nothing failed
              if (!held) console.log(`${tag} ❌ Grab failed for ${named(name(d.index))}: ${err.message}`);
              post({ type: 'grabFailed', index: d.index, badSource: isSourceFailure(err), refused: refusedBy(err), linkGone: linkGone(err), left: leftAfter(err, c, play), ...(held ? { held } : {}) });
            });
          return;
        }
        case 'check':
          check(d.index);
          return;
        case 'prepare': {
          const why = { gemini: 'its Gemini', slow: `its NZB not here after ${NZB_WAIT_MS / 1000} s` };
          if (d.before) console.log(`${tag} ⏩ #${d.index + 1} goes before ${d.before.map(b => `#${b.index + 1} (${why[b.why]})`).join(', ')}`);
          console.log(`${tag} 🚀 Submitting ${named(name(d.index))} [${played(d.index).indexerName}] to the Backend`);
          void prepare(d.index);
          return;
        }
        case 'cancel': {
          // Stopped: Codename: Kaiju hands the Backend nothing more; a prepare it has begun goes on.
          runOf(d.index).cancelled = true;
          return;
        }
        case 'park':
          console.log(`${tag}   ⚠️ Library hit deferred (list order) — ${named(list[d.index].title.substring(0, 60))} [${list[d.index].indexerName}]`);
          return;
        case 'settle': {
          const c = list[d.index];
          checks.abort();
          deferred.hunt = { source: played(d.index), skipped: walk.skippedAbove(d.index), release: c };
          if (d.via === 'library') {
            const data = hits.get(d.index)!;
            console.log(`${tag} 📚 Library hit — ${named(c.title)} [${c.indexerName}]`);
            remember({ source: c, play, ready: data });
            sessionResolve(data, c.title);
            console.log(`${tag} ✅ Resolved via library in ${seconds()}s`);
          } else {
            console.log(`${tag} ✅ Resolved in ${seconds()}s — ${named(c.title)} [${played(d.index).indexerName}]`);
            sessionResolve(runOf(d.index).video!, c.title);
          }
          checkPieces(sessionKey, deferred);
          return;
        }
        case 'backup': {
          const c = list[d.index];
          const data = hits.get(d.index)!;
          deferred.backupUrls!.add(c.nzbUrl);
          deferred.backupStreams!.push({ nzbUrl: c.nzbUrl, videoPath: data.videoPath, title: c.title, indexerName: c.indexerName, candidateIndex: d.index + 1 });
          remember({ source: c, play, ready: data });
          console.log(`${tag}   📦 #${d.index + 1} Backup ready (library hit, videoPath: ${named(data.videoPath)}) — ${named(c.title.substring(0, 60))} [${c.indexerName}]`);
          return;
        }
        case 'askBackups':
          console.log(`${tag} 🛟 No sure Source left: asking the backup indexers, the maybes held meanwhile`);
          backups!().then(({ candidates, next }) => { backups = next; takeLate(candidates, 'the backup indexers'); })
            .catch(err => console.error(`${tag} The backup indexers' Sources not taken:`, err))
            .finally(() => { if (!walk.done) post({ type: 'closed', backups: backups !== undefined }); });
          return;
        case 'last': {
          const min = (s: number) => `${(s / 60).toFixed(1)} min`;
          console.log(`${tag} ⏬ ${named(name(d.index))} goes last: its video runs ${min(d.length)}, #${d.longer.index + 1}'s ${min(d.longer.length)}, TMDB says ${min(play.length!)} (not marked dead)`);
          return;
        }
        case 'skipIndexer':
          console.log(`${tag} ⏭️ ${d.indexer} refused a grab: skipped for the rest of the Walk, its Sources kept`);
          return;
        case 'ceiling':
          console.log(`${tag} 🛑 Walk stopped: ${d.grabs} grabs, the most one Walk makes — ending as if the list had run out`);
          return;
        case 'settleNone':
          if (d.end === 'stopped') return; // the session is settled as stopped below
          if (d.end === 'held') {
            // No failure: a press begins the hunt again, with these limits, and goes on down the list.
            console.log(`${tag} ⏹️ Ambush ended: the Sources left wait for a press, as their indexers gave all they may before one (${seconds()}s)`);
            sessionReject(new Error('Ambush ended: the Sources left wait for a press'));
            return;
          }
          if (d.end === 'ran-out') console.log(`${tag} ❌ Exhausted all ${list.length} candidates`);
          console.log(`${tag} Pipeline ended without resolution (${seconds()}s)`);
          sessionReject(nothingToPlay('All candidates exhausted'));
          return;
        case 'markDead': {
          // A bad Source is remembered dead, so no later play grabs it again.
          const c = list[d.index];
          failedFor(play, c); // and a way Search memory holds that found it is forgotten
          // A gone link, or a Source the check blocked, is bad for every episode: the mark is the Source's.
          // A pack blocked on its wanted episode is remembered for that episode only, as a prepare failure is
          // (isBadForEveryEpisode: one rule, a clicked entry's marks too).
          const r = runOf(d.index);
          const dead = d.cause === 'grab' ? r.grabError! : d.cause === 'prepare' ? r.prepareError! : r.checkError!;
          remember({ source: d.cause === 'prepare' ? { ...c, size: r.video?.videoSize || c.size } : c, play, dead, everyEpisode: isBadForEveryEpisode(dead) });
          return;
        }
      }
    };

    // A stop (a newer list request, a settings change) ends the Walk at once, its checks with it. The player leaving
    // lets a copy being prepared finish.
    asking.signal.addEventListener('abort', () => { checks.abort(); post({ type: 'stop', finish: !controller.signal.aborted }); }, { once: true });
    controller.signal.addEventListener('abort', () => post({ type: 'stop' }), { once: true });
    // Late Sources: put in the list where the Walk takes them, the library hits after them moved along.
    const insert = (at: number, late: RegenerationCandidate[]) => {
      if (late.length === 0) return;
      list.splice(at, 0, ...late);
      shiftPlaces(hits, at, late.length);
      post({ type: 'more', at, count: late.length });
    };
    const takeLate = (whole: RegenerationCandidate[], from = 'a slower indexer') => {
      if (walk.done || asking.signal.aborted) return;
      const ordered = sureFirst(inHuntOrder(play, whole));
      const place = placesOf(ordered);
      const fresh = mergeLate(list, ordered);
      for (const c of fresh) lookUpIn(c); // their odd names' lookups start as they join
      // A late copy of a Release the Walk came to joined its Sources (here, or already in the list's Regeneration group,
      // whose candidates these are), on an indexer that has not refused: one the Walk has no verdict on is grabbed
      // again, one it passed by entered. The sure ones before the late sure Sources, the maybes after them.
      const comeBack = (maybes: boolean) => {
        const indexes = list.slice(0, walk.reached).flatMap((c, index) => {
          const r = runs.get(index);
          if ((c.flow === 'maybe') !== maybes || (r && !(r.grabbedOf !== undefined && sourcesOf(c).length > r.grabbedOf))) return [];
          return indexersLeft(c, play).some(i => !skips(i)) ? [index] : [];
        });
        if (indexes.length > 0) post({ type: 'joined', indexes });
      };
      comeBack(false);
      // The sure ones, a run at a time: those that go before the same Source of the list are put in together.
      const sure = fresh.filter(c => c.flow !== 'maybe');
      for (let from = walk.reached; sure.length > 0;) {
        from = Math.max(from, walk.reached);
        while (from < list.length && list[from].flow !== 'maybe' && place(list[from]) < place(sure[0])) from++;
        const next = from < list.length && list[from].flow !== 'maybe' ? place(list[from]) : Infinity;
        const run = sure.splice(0, Math.max(1, sure.findIndex(c => place(c) > next) < 0 ? sure.length : sure.findIndex(c => place(c) > next)));
        insert(from, run);
        from += run.length;
      }
      // The maybes: before the unsure odd names the Walk has not reached, which go last.
      const maybes = fresh.filter(c => c.flow === 'maybe');
      const unsure = (c: RegenerationCandidate) => c.nameCheck === 'unsure';
      const firstUnsure = list.findIndex((c, i) => i >= walk.reached && c.flow === 'maybe' && unsure(c));
      insert(firstUnsure < 0 ? list.length : firstUnsure, maybes.filter(c => !unsure(c)));
      insert(list.length, maybes.filter(unsure));
      comeBack(true);
      if (fresh.length > 0) console.log(`${tag} ➕ ${fresh.length} late Source(s) from ${from} joined the Walk`);
    };

    own.pressed = () => post({ type: 'pressed' });
    own.passBy = source => {
      const index = list.findIndex(c => sourceKey(c) === source);
      if (index >= 0) post({ type: 'passBy', index });
    };
    for (const d of walk.start()) run(d);
    if (walk.done) finish();
    if (more) {
      const notTaken = (err: unknown) => console.error(`${tag} Late Sources not taken:`, err);
      for (const look of looks) look.then(whole => takeLate(whole)).catch(notTaken);
      more.then(whole => takeLate(whole)).catch(notTaken)
        .finally(() => { if (!walk.done) post({ type: 'closed' }); });
    }
    unwatch = late?.(whole => takeLate(whole));
    await finished;

    // ── Summary ──────────────────────────────────────────────────
    const members = walk.snapshot();
    const healthy = members.filter(m => m.check === 'healthy').length;
    const dead = walk.failedCount;
    const skipped = members.filter(m => m.library === 'duplicate' || m.library === 'mismatch').length;
    const divider = '┄'.repeat(120);
    console.log(`${tag} ${divider}`);
    console.log(`${tag}   ${members.length} checked · ${healthy} healthy · ${dead} dead · ${skipped} skipped · ${walk.grabCount} grabbed · ${seconds()}s`);
    console.log(`${tag}   ⚙️  pool: ${settings.candidateCount} · list order · only the Source played is prepared · at most ${WALK_MAX_GRABS} grabs`);
    console.log(`${tag} ${divider}`);
    for (const m of members) {
      const c = list[m.index];
      const r = runs.get(m.index);
      const status = m.library === 'played' ? 'primary (library)'
        : m.prepare === 'done' ? 'primary'
        : m.library === 'backup' ? 'backup (library)'
        : m.library === 'duplicate' ? 'duplicate'
        : m.library === 'mismatch' ? 'skipped (other container)'
        : m.prepare === 'cancelled' ? 'cancelled'
        : m.prepare === 'failed' ? 'prepare-failed'
        : walk.waitsForPress(m) ? 'waits for a press'
        : m.grab === 'failed' ? 'grab-failed'
        : m.check === 'blocked' ? 'dead'
        : m.check === 'error' ? 'check-error'
        : m.short && m.check === 'healthy' ? 'last (short)'
        : m.check === 'healthy' ? 'standby'
        : 'unfinished';
      const ct = r?.containerType ? `[${r.containerType}${r.video?.videoSize ? ` · ${formatBytes(r.video.videoSize)}` : ''}] ` : '';
      console.log(`${tag}   #${m.index + 1} ${ct}${named(c.title.substring(0, 60))} [${c.indexerName}] → ${status}`);
    }

  } catch (err) {
    if (!controller.signal.aborted) console.error(`${tag} Error:`, err);
    sessionReject(err instanceof Error ? err : new Error(String(err)));
  } finally {
    checks.abort();
    unwatch?.();
    if (activeSessions.get(sessionKey) === own) {
      activeSessions.delete(sessionKey);
      claimedSessions.delete(sessionKey);
      presses.delete(sessionKey);
    }
    // A run that ends with nothing to play settles its session whatever the way out (an early end such as every
    // Source remembered dead, or a stop), so a press waiting on it goes on at once. Settling twice does nothing.
    if (deferred.resolvedData === undefined) {
      sessionReject(asking.signal.aborted ? new Error('Play entry stopped') : nothingToPlay('The Play entry found no Source to play'));
    }
    // Persist end-of-pipeline state — captures final backup arrays + lastVettedUrl
    // so a Play entry click after addon restart can serve from the vetted backups.
    saveSessionsToDisk();
    // A session that found nothing to play is dropped at once, so the next press of the Play entry checks again
    // (dead Sources stay remembered and are skipped).
    if (sessionPromises.get(sessionKey) !== deferred) {
      // Dropped meanwhile: its video was gone, and another hunt has the title.
    } else if (deferred.resolvedData === undefined) {
      sessionPromises.delete(sessionKey);
      saveSessionsToDisk();
    } else {
      // Keep session promise available for SESSION_TTL_MS so auto-play / binge watching can find it after episodes finish
      const timer = setTimeout(() => {
        sessionPromises.delete(sessionKey);
        cleanupTimers.delete(sessionKey);
        endPieceChecks(key => key === sessionKey);
        saveSessionsToDisk();
      }, SESSION_TTL_MS);
      cleanupTimers.set(sessionKey, timer);
    }
  }
}
