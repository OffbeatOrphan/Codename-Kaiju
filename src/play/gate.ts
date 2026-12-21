/**
 * The Distributor's gate in a showing (distributor/README.md, "The gate"): all of it is here, so the showing's own files
 * change little. Only while `distributor.inUse()`; otherwise a showing goes as it did before.
 *
 * A grabbed copy is checked twice side by side, by today's check and by the gate; it counts as healthy once today's
 * check says so and the gate's `send` said yes. It goes to AltMount cleaned, its tag at the end of the upload's name,
 * while the gate's check goes on, and it plays only once AltMount has it ready and the gate is open: GATE_WAIT_MS at
 * most after ready. A copy let go is refused, its AltMount job cancelled and deleted, then forgotten, in that order.
 *
 * The Distributor knows a piece by one copy only, and AltMount joins two uploads of one name. So showings that have the
 * same pieces at once (a Ambush and a click, two episodes of one RAR pack) share one registration, which is let go
 * with the last of them; and an upload is not begun anew until AltMount gave up the one let go before it.
 *
 * A copy that is ready stays registered, the last MAX_READY of them, and plays again at once with no new check. One no
 * longer registered plays at once too: the Distributor passes the pieces of no copy straight through. Every hole found
 * while a copy plays is logged; a `big_hole` also marks it dead once its showing is over.
 */

import { configData } from '../config/index.js';
import { distributor } from '../distributor/index.js';
import type { CheckVerdict, CopyCheck, CopyToCheck, DistributorNotice } from '../distributor/types.js';
import { cleanNzb, type CleanedNzb } from '../backends/nzbCleanup.js';
import { GoesLastError, isSourceFailure, seasonEpisodeOf, sourceFailure, type Backend, type GateUpload, type PreparedVideo } from '../backends/types.js';
import { getCachedNzbContent } from '../health/nzbContentCache.js';
import type { HealthCheckResult } from '../health/types.js';
import { logStep } from '../utils/stepTiming.js';
import { evictReadyByVideoPath, remember, type RememberedSource } from './sourceMemory.js';
import type { PlayContext } from './playContext.js';

/** Default how long a copy AltMount has ready waits for its gate (`gate_wait_sec`): past that it gives way, not dead. */
export const GATE_WAIT_MS = 2_000;
const GATE_WAIT_MIN_SEC = 1;
const GATE_WAIT_MAX_SEC = 10;
/** The Distributor says `slow` long before this (`slow_copy_sec`, 10 s at most): a check that says nothing at all never
 *  holds a showing up. */
export const SEND_LIMIT_MS = 30_000;
/** How long a copy waits for AltMount to give up an earlier upload of the same NZB. A refused one ends in about 2 s. */
export const CLEANUP_WAIT_MS = 5_000;
/** A showing is over when no player asked for its video for this long: a seek or a pause closes the stream too. */
export const SHOWING_OVER_MS = 10 * 60_000;
/** Ready copies kept registered: the Distributor holds the first pieces of each in memory until it is forgotten. */
export const MAX_READY = 4;

/** Configured gate wait after AltMount is ready (`gate_wait_sec`, 1..10 s), defaulting to GATE_WAIT_MS. */
function gateWaitMs(): number {
  const sec = configData.distributor?.settings?.gate_wait_sec;
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return GATE_WAIT_MS;
  return Math.round(Math.min(GATE_WAIT_MAX_SEC, Math.max(GATE_WAIT_MIN_SEC, sec)) * 1000);
}

/** The Source a copy's NZB came from, as the check and the step lines know it. */
export interface GateSource {
  nzbUrl: string;
  title?: string;
  indexerName?: string;
  /** The episode selector AltMount is sent. */
  episodePattern?: string;
  isSeasonPack?: boolean;
  episodesInSeason?: number;
}

/** One upload to AltMount of a registered copy. */
interface Upload {
  backend: Pick<Backend, 'cancel'>;
  /** Set once the NZB went up (gateUpload): before that there is nothing in AltMount to stop. */
  sent: boolean;
  /** AltMount's job, once its answer named it. */
  job?: string;
  settled: Promise<void>;
}

/** A copy's pieces as the Distributor holds them, shared by every showing that has them now. */
interface Registration {
  id: string;
  key: string;
  nameTag: string;
  check: CopyCheck;
  /** The Distributor child generation when registered: a change means it restarted since. */
  generation: number;
  /** The program stopped under its check: what AltMount said of the copy then says nothing of the copy. */
  interrupted: boolean;
  /** The child generation its NZB first went up to AltMount under. */
  uploadedUnder?: number;
  /** How its check ended. */
  ended?: CheckVerdict;
  /** The showings that have it, and the ready videos kept of it. */
  holders: number;
  uploads: Set<Upload>;
  /** A video of it is ready: AltMount keeps it. */
  ready: boolean;
  /** The player's streams of it open now, what the Distributor was told of it last, and the end of its showing. */
  open: number;
  told: Promise<void>;
  showing?: NodeJS.Timeout;
  bigHole?: DistributorNotice;
  unlisten?: () => void;
}

/** One showing's copy under the gate, from its check until it is let go or ready. */
export interface GateCopy {
  /** The NZB as grabbed, and as cleaned for AltMount. */
  readonly grabbed: string;
  readonly cleaned: CleanedNzb;
  /** Its dead mark is the wanted episode's only: a pack of loose files. */
  readonly episodeOnly: boolean;
  /** The gate's answers for this showing; a copy let go gets `stopped` at once. Never rejected, `gate` never before `send`. */
  send: Promise<CheckVerdict>;
  gate: Promise<CheckVerdict>;
  sendNow?: CheckVerdict;
  gateNow?: CheckVerdict;
  registration?: Registration;
  /** Ends the answers above, and the work before its upload (the grab, Unscramble): letGo's. */
  readonly stopped: (reason: string) => void;
  readonly halt: AbortController;
  /** Set once it is let go, or ready: the showing holds it no more. */
  over?: Promise<void>;
}

/** The registered copies a showing may share, by their pieces. */
const registrations = new Map<string, Registration>();
/** The copies let go that AltMount is still giving up, by their upload's tag. */
const cleanups = new Map<string, Promise<unknown>>();
let registered = 0;

/** What `work` gives, or undefined when it took longer than `ms`. */
function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// ── The check ─────────────────────────────────────────────────────────

/** The gate's step lines: `ended` says how, `reason` why when it did not open. `joined`: the copy was under check, or
 *  ready, for another showing; its `ms` is this showing's own wait. */
function stepLine(step: 'gate_send' | 'gate_open', source: GateSource, v: CheckVerdict, joined = false): void {
  logStep({
    step, source: source.indexerName, title: source.title, ms: v.ms, ok: v.ok, yes: v.yes,
    ended: v.ok ? step.slice('gate_'.length) : v.why === 'stopped' && v.reason === 'timeout' ? 'timeout' : v.why,
    ...(v.ok ? {} : { reason: v.reason }), ...(joined ? { joined } : {}),
  });
}

/** Whether the program is up and has its provider, waited for as long as the client waits: before that it checks nothing. */
const isBack = (): Promise<boolean> => distributor.configure().then(error => !error, () => false);

/** Ask the Distributor to check `ask`. A check that stopped because the program did is asked again, once, when the
 *  program is back: the copy is neither dead nor slow for it. */
function askTwice(ask: CopyToCheck, onInterrupted: () => void): CopyCheck {
  const from = Date.now();
  let stopped = false;
  let late = 0;
  let current = distributor.check(ask);
  let second: Promise<CopyCheck | undefined> | undefined;
  const askAgain = () => second ??= (async () => {
    onInterrupted();
    if (!await isBack() || stopped) return undefined;
    late = Date.now() - from;
    return current = distributor.check(ask);
  })();
  const answer = async (first: CopyCheck, which: 'send' | 'gate'): Promise<CheckVerdict> => {
    const v = await first[which];
    if (v.ok || v.why !== 'stopped' || stopped) return v;
    const again = await (await askAgain())?.[which];
    return again ? { ...again, ms: again.ms + late } : v;
  };
  const first = current;
  return { id: ask.id, send: answer(first, 'send'), gate: answer(first, 'gate'), stop: () => { stopped = true; current.stop(); } };
}

/** The copy's registration: the one another showing has of the same pieces, else a new one. Undefined when the copy was let
 *  go while it waited for AltMount to give up an earlier upload of it. */
async function register(copy: GateCopy, episodes: number | undefined): Promise<{ registration: Registration; joined: boolean } | undefined> {
  const { pieces, extras, firstPieces, nameTag } = copy.cleaned;
  const cleanup = cleanups.get(nameTag);
  // Registered now, its pieces would be this copy's and AltMount's import of the refused one would go on.
  if (cleanup) await within(cleanup, CLEANUP_WAIT_MS);
  if (copy.over) return undefined;
  // The tag names the whole NZB; a pack of loose files registers the wanted episode's pieces only.
  const key = `${nameTag}/${pieces.length}/${pieces[0] ?? ''}`;
  const known = registrations.get(key);
  if (known && known.ended?.ok !== false) {
    known.holders++;
    return { registration: copy.registration = known, joined: true };
  }
  const id = `${nameTag}-${++registered}`;
  const registration: Registration = {
    id, key, nameTag, generation: distributor.generation?.() ?? 0, interrupted: false, holders: 1, uploads: new Set(), ready: false, open: 0, told: Promise.resolve(),
    check: askTwice({
      id, pieces,
      ...(extras.length > 0 ? { extras } : {}),
      ...(firstPieces.length > 0 ? { firstPieces } : {}),
      ...(episodes ? { episodes } : {}),
    }, () => { registration.interrupted = true; }),
  };
  registrations.set(key, registration);
  void registration.check.gate.then(v => { registration.ended = v; });
  return { registration: copy.registration = registration, joined: false };
}

/** Start the gate's check of a cleaned NZB. `stop` lets the copy go, at whatever point its showing has it. */
function startCheck(source: GateSource, grabbed: string, cleaned: CleanedNzb, episodeOnly: boolean, stop?: AbortSignal): GateCopy {
  const startedAt = Date.now();
  let stopped!: (v: CheckVerdict) => void;
  const end = new Promise<CheckVerdict>(resolve => { stopped = resolve; });
  const short = (why: 'slow' | 'incomplete' | 'stopped', reason: string): CheckVerdict =>
    ({ ok: false, why, reason, yes: copy.sendNow?.yes ?? 0, ms: Date.now() - startedAt });
  const copy: GateCopy = { grabbed, cleaned, episodeOnly, send: end, gate: end, halt: new AbortController(), stopped: reason => stopped(short('stopped', reason)) };
  const episodes = !episodeOnly && source.isSeasonPack && (source.episodesInSeason ?? 0) > 1 ? source.episodesInSeason : undefined;
  const joining = register(copy, episodes);
  let joined = false;
  const own = (v: CheckVerdict): CheckVerdict => (joined ? { ...v, ms: Date.now() - startedAt } : v);
  copy.send = Promise.race([end, joining.then(async r => {
    if (!r) return end;
    joined = r.joined;
    // It plays now and is dead once that showing is over: no other showing begins with it.
    if (r.registration.bigHole) return short('incomplete', 'big_hole');
    return own(await within(r.registration.check.send, SEND_LIMIT_MS) ?? short('slow', 'no answer'));
  })]);
  copy.gate = copy.send.then(send => (send.ok ? Promise.race([end, copy.registration!.check.gate.then(own)]) : send));
  void copy.send.then(v => { copy.sendNow = v; stepLine('gate_send', source, v, joined); });
  // A copy short of `send` has no gate to open: its one line is gate_send's.
  void copy.gate.then(v => { copy.gateNow = v; if (copy.sendNow?.ok) stepLine('gate_open', source, v, joined); });
  if (stop?.aborted) void letGo(copy, 'stopped');
  else stop?.addEventListener('abort', () => { void letGo(copy, 'stopped'); }, { once: true });
  return copy;
}

/** The program stopped under the copy's check or restarted since it was registered, or is not up now. */
const wentDown = async (copy: GateCopy): Promise<boolean> =>
  copy.registration?.interrupted === true
  || (copy.registration !== undefined && (distributor.generation?.() ?? 0) !== copy.registration.generation)
  || await distributor.health().catch(() => null) === null;

const isHealthyStatus = (r: HealthCheckResult): boolean =>
  r.status === 'verified' || r.status === 'verified_stored' || r.status === 'verified_archive';

/** The copy's own fault: dead for every episode (`badGrab`, isBadGrab), or for the wanted one of a pack of loose files. */
function deadError(reason: string, episodeOnly: boolean): Error {
  const err = sourceFailure(`Gate: ${reason}`, false, episodeOnly);
  return episodeOnly ? err : Object.assign(err, { badGrab: true });
}

/** A check's answer with the gate beside: `gate`, the healthy copy to prepare; `dead`, why the gate blocked it. */
export interface GatedResult { result: HealthCheckResult; gate?: GateCopy; dead?: Error }

const blockedByGate = (reason: string, episodeOnly: boolean, today?: HealthCheckResult): GatedResult =>
  ({ result: { ...today, status: 'blocked', playable: false, message: `Gate: ${reason}`, episodeOnly }, dead: deadError(reason, episodeOnly) });

/**
 * Today's check (`runToday`) and the gate's side by side, once the copy's NZB is grabbed. The copy is healthy once
 * today's check says so and the gate's `send` said yes; then it is returned, to prepare. `bad` blocks it (dead: for
 * every episode, or the wanted one of a pack of loose files); `slow` and `incomplete` make it an error: it gives way, not
 * dead. `stop` ends the copy's part in the showing (its hunt ended, or its check is run again later): it is let go, and
 * the answer is today's alone, for nothing prepares it. While the Distributor is not in use: today's check alone.
 */
export async function checkWithGate(source: GateSource, runToday: () => Promise<HealthCheckResult>, stop?: AbortSignal): Promise<GatedResult> {
  if (!distributor.inUse()) return { result: await runToday() };
  const start = (): GateCopy | GatedResult | undefined => {
    const nzb = getCachedNzbContent(source.nzbUrl);
    if (nzb === undefined) return undefined;
    const cleaned = cleanNzb(nzb, {
      title: source.title ?? '',
      ...(seasonEpisodeOf(source.episodePattern) ?? {}),
      ...(source.episodePattern ? { episodePattern: source.episodePattern } : {}),
    });
    const episodeOnly = cleaned.episodeOnly;
    if (!cleaned.dead) return startCheck(source, nzb, cleaned, episodeOnly, stop);
    stepLine('gate_send', source, { ok: false, why: 'bad', reason: cleaned.dead, yes: 0, ms: 0 });
    return blockedByGate(cleaned.dead, episodeOnly);
  };
  let copy = start();
  if (copy && 'result' in copy) return copy;
  let today: HealthCheckResult;
  try {
    today = await runToday();
    // Today's check asks through the Distributor too: one its restart broke is run again, once, when it is back.
    if (today.status === 'error' && copy && !copy.over && await wentDown(copy) && await isBack()) today = await runToday();
  } catch (err) {
    if (copy) void letGo(copy, 'check failed');
    throw err;
  }
  if (!isHealthyStatus(today)) {
    const gate = copy?.sendNow;
    if (copy) void letGo(copy, 'not healthy');
    // A missing piece the gate already found is the copy's own fault, even when today's check could not answer.
    return copy && today.status === 'error' && gate?.ok === false && gate.why === 'bad' ? blockedByGate(gate.reason, copy.episodeOnly, today) : { result: today };
  }
  // A copy whose NZB came only with today's check: its gate check starts now.
  copy ??= start();
  if (!copy) return { result: { ...today, status: 'error', playable: false, message: 'Gate: no NZB to check' } };
  if ('result' in copy) return copy;
  const send = await copy.send;
  if (send.ok && !copy.over) return { result: today, gate: copy };
  void letGo(copy, 'not sent');
  if (stop?.aborted) return { result: today };
  if (!send.ok && send.why === 'bad') return blockedByGate(send.reason, copy.episodeOnly, today);
  return { result: { ...today, status: 'error', playable: false, message: `Gate: ${send.ok ? 'stopped' : `${send.why} (${send.reason})`}` } };
}

// ── The prepare ───────────────────────────────────────────────────────

/** The error of a gate that will not open: `bad` is the copy's fault (dead), anything else gives way. */
function shutError(copy: GateCopy, v: CheckVerdict, waitMs = gateWaitMs()): Error {
  const { why, reason } = v as Extract<CheckVerdict, { ok: false }>;
  if (why === 'bad') return deadError(reason, copy.episodeOnly);
  return new Error(reason === 'timeout'
    ? `Gate: not open ${waitMs / 1000} s after AltMount had the copy ready, it gives way`
    : `Gate: ${why} (${reason}), the copy gives way`);
}

const LEFT_WAITING = 'AltMount was left without an answer for a piece';

/** AltMount's failure of a copy, not the copy's fault when the Distributor was down while AltMount had it, or did not answer
 *  it in time for a piece: but for a copy the provider lacks a piece of. Asked before the copy is let go. */
async function faultOf(copy: GateCopy, err: unknown): Promise<unknown> {
  if (!isSourceFailure(err)) return err;
  const answers = await distributor.answers(copy.registration!.id);
  const why = await wentDown(copy) || !answers ? 'the Distributor stopped while AltMount had the copy'
    : (answers.unanswered || answers.late) && !answers.missing ? LEFT_WAITING : undefined;
  return why ? new Error(`Gate: ${why}, it gives way (${(err as Error).message})`) : err;
}

/** Why a copy AltMount has ready may not play: with no answer for a piece AltMount takes the sizes in the NZB, which are
 *  wrong, and the film would break off or seek wrong. A ready copy that was kept was asked about then. */
async function notToBePlayed(r: Registration): Promise<string | undefined> {
  if (r.ready) return undefined;
  const answers = await distributor.answers(r.id);
  if (!answers || (distributor.generation?.() ?? 0) !== r.uploadedUnder) return 'the Distributor stopped while AltMount had the copy';
  return answers.unanswered ? LEFT_WAITING : undefined;
}

/**
 * Prepare a healthy copy in AltMount while its gate check goes on, and give its video once both said yes: AltMount
 * has it ready and the gate opened, `gate_wait_sec` (default GATE_WAIT_MS) at most after ready; then `probe` reads its first byte, and it is
 * kept as ready for the player's streams (streamOpened) and a replay. A gate that says `bad` while AltMount prepares
 * refuses the copy and fails the prepare at once, dead, without waiting for AltMount; any other end lets the copy go and
 * fails it, not dead. AltMount's own failure of a copy is the copy's only once the gate opened too, waited for as long, and
 * when AltMount got an answer for every piece (faultOf); without one a ready copy does not play either. `prepare` gets a signal that stops its work before the upload, reports AltMount's job, and receives
 * the `gateUpload` callback supplying the cleaned NZB and upload tag.
 */
export async function prepareWithGate(
  copy: GateCopy,
  backend: Pick<Backend, 'cancel'>,
  about: { source: RememberedSource; play?: PlayContext },
  work: {
    prepare: (stop: AbortSignal, onJob: (jobId: string) => void, gateUpload: GateUpload) => Promise<PreparedVideo>;
    probe: (video: PreparedVideo) => Promise<void>;
  },
): Promise<PreparedVideo> {
  const shut = (v: CheckVerdict, waitMs?: number): Error => { void letGo(copy, 'gate shut'); return shutError(copy, v, waitMs); };
  // Its gate shut while it waited its turn, or it was let go: it never goes up.
  if (copy.gateNow?.ok === false) throw shut(copy.gateNow);
  if (copy.over) throw new Error('Gate: the copy was let go');
  const upload: Upload = { backend, sent: false, settled: Promise.resolve() };
  const gateUpload: GateUpload = (grabbed, info) => {
    upload.sent = true;
    copy.registration!.uploadedUnder ??= distributor.generation?.() ?? 0;
    return { nzb: grabbed === copy.grabbed ? copy.cleaned.nzb : cleanNzb(grabbed, info).nzb, nameTag: copy.cleaned.nameTag };
  };
  const answered = work.prepare(copy.halt.signal, jobId => { upload.job = jobId; }, gateUpload);
  upload.settled = answered.then(() => {}, () => {});
  const { uploads } = copy.registration!;
  uploads.add(upload);
  const waitMs = gateWaitMs();
  const first = await Promise.race([
    answered.then(video => ({ video }), (err: unknown) => ({ err })),
    copy.gate.then(v => (v.ok ? new Promise<never>(() => {}) : { shut: v })),
  ]);
  if ('shut' in first) throw shut(first.shut);
  if ('err' in first) {
    if (first.err instanceof GoesLastError) {
      // Nothing went up: the copy stays checked for when it is handed over last.
      uploads.delete(upload);
      throw first.err;
    }
    // AltMount fails a copy the same way when the provider went silent under it. An open gate
    // proves it was the copy, so a gate not open yet has its say first, no longer than for a ready copy.
    const proof = isSourceFailure(first.err) ? await within(copy.gate, waitMs) : undefined;
    if (proof && !proof.ok && proof.why === 'bad') throw shut(proof);
    const fault = await faultOf(copy, first.err);
    void letGo(copy, 'prepare failed');
    if (isSourceFailure(first.err) && !proof?.ok) {
      throw new Error(`Gate: AltMount failed the copy before its pieces were proved there, it gives way (${(first.err as Error).message})`);
    }
    throw fault;
  }
  const { video } = first;
  const gate = await within(copy.gate, waitMs);
  if (gate === undefined) {
    void letGo(copy, 'timeout');
    throw shutError(copy, { ok: false, why: 'stopped', reason: 'timeout', yes: copy.sendNow?.yes ?? 0, ms: 0 }, waitMs);
  }
  if (!gate.ok) throw shut(gate, waitMs);
  const why = await notToBePlayed(copy.registration!);
  if (why) {
    void letGo(copy, 'not answered');
    throw new Error(`Gate: ${why}, what it made of it may be wrong, the copy gives way`);
  }
  try {
    await work.probe(video);
  } catch (err) {
    const fault = await faultOf(copy, err);
    void letGo(copy, 'first byte');
    throw fault;
  }
  if (copy.over) throw new Error('Gate: the copy was let go');
  keepReady(video.videoPath, copy, about);
  return video;
}

/**
 * Let a copy go (refused, stopped, its hunt ended). When no other showing has it, it is refused in the Distributor if it
 * went to AltMount, AltMount's job cancelled and deleted once AltMount answered the upload, then forgotten. Once only, and
 * never a ready one; the caller need not wait.
 */
export function letGo(copy: GateCopy, reason: string): Promise<void> {
  if (copy.over) return copy.over;
  copy.over = copy.registration ? release(copy.registration) : Promise.resolve(); // refuses it first
  copy.stopped(reason);
  // Never the upload itself: AltMount's answer names the job to cancel, and comes at once for a refused copy.
  copy.halt.abort();
  return copy.over;
}

/** One holder fewer. The last one ends the registration. */
function release(r: Registration): Promise<void> {
  if (--r.holders > 0) return Promise.resolve();
  if (registrations.get(r.key) === r) registrations.delete(r.key);
  r.unlisten?.();
  clearTimeout(r.showing);
  const sent = r.ready ? [] : [...r.uploads].filter(u => u.sent);
  const refused = sent.length > 0 ? distributor.refuse(r.id).catch(() => {}) : r.told;
  r.check.stop();
  const done = (async () => {
    await refused;
    for (const upload of sent) {
      await upload.settled;
      // Another showing uploaded the same NZB since: AltMount has one job for both, and it is that showing's now.
      if ([...registrations.values()].some(other => other.nameTag === r.nameTag)) continue;
      // An answer that failed names no job: the tag in the upload's name finds it.
      await upload.backend.cancel(upload.job ?? r.nameTag).catch(() => {});
    }
    await distributor.forget(r.id).catch(() => {});
  })();
  if (sent.length > 0) {
    const cleanup = Promise.all([cleanups.get(r.nameTag), done]).finally(() => { if (cleanups.get(r.nameTag) === cleanup) cleanups.delete(r.nameTag); });
    cleanups.set(r.nameTag, cleanup);
  }
  return done;
}

// ── A ready copy, as it plays ─────────────────────────────────────────

/** The ready videos of registered copies by video path, the latest used last: the player's stream names the video. */
const readyVideos = new Map<string, { registration: Registration; source: RememberedSource; play?: PlayContext; episodeOnly: boolean }>();
/** Videos marked dead for a big hole: AltMount still serves them. */
const holed = new Set<string>();

/** Whether a video a showing remembers was marked dead after its showing: it is not played again. */
export function hasBigHole(videoPath: string): boolean {
  return holed.has(videoPath);
}

function drop(videoPath: string): void {
  const ready = readyVideos.get(videoPath);
  if (!ready) return;
  readyVideos.delete(videoPath);
  void release(ready.registration);
}

/** Log each hole check ahead finds in the copy, once: the Distributor tells the last big hole again when its notices are
 *  asked for again, and every hole when a showing goes on. Only a big one marks the copy dead. Returns its end. */
function listenForHoles(r: Registration, source: RememberedSource): () => void {
  const logged = new Set<string>();
  return distributor.onNotice(n => {
    if (n.copy !== r.id) return;
    const hole = `${n.type}/${n.at}`;
    if (n.of > 0 && !logged.has(hole)) {
      logged.add(hole);
      logStep({
        step: 'check_ahead_hole', source: source.indexerName, title: source.title, ms: 0, ok: n.type !== 'big_hole',
        result: n.type, missing: n.missing, at: n.at, of: n.of,
      });
    }
    if (n.type !== 'big_hole') return;
    r.bigHole = n;
    if (r.open === 0 && !r.showing) markDead(r, n);
  });
}

/** The copy is the ready video's from now on, no longer its showing's. */
function keepReady(videoPath: string, copy: GateCopy, about: { source: RememberedSource; play?: PlayContext }): void {
  const r = copy.registration!;
  copy.over = Promise.resolve();
  r.ready = true;
  r.unlisten ??= listenForHoles(r, about.source);
  drop(videoPath);
  holed.delete(videoPath);
  readyVideos.set(videoPath, { registration: r, source: about.source, play: about.play, episodeOnly: copy.episodeOnly });
  for (const [path, { registration: old }] of readyVideos) {
    if (readyVideos.size <= MAX_READY) break;
    if (path !== videoPath && old.open === 0 && !old.showing) drop(path);
  }
}

function markDead(r: Registration, hole: DistributorNotice): void {
  for (const [path, ready] of readyVideos) {
    if (ready.registration !== r) continue;
    const dead = deadError(`${hole.missing} pieces missing, a big hole at ${hole.at} of ${hole.of}`, ready.episodeOnly);
    remember({ source: ready.source, play: ready.play, dead, everyEpisode: !ready.episodeOnly });
    evictReadyByVideoPath(path, false);
    holed.add(path);
    drop(path);
  }
}

/** Tell the Distributor whether the copy plays, one after the other: a seek closes a stream and opens the next. */
function tell(r: Registration, playing: boolean): void {
  r.told = r.told.then(() => distributor.playing(r.id, playing)).catch(() => {});
}

/**
 * A player's stream of this video opened (the /v route, through playingFile.ts): its copy is `playing` while any of its
 * streams is open. Returns the stream's end, to call once. A video of no registered copy is not marked.
 */
export function streamOpened(videoPath: string): () => void {
  const ready = readyVideos.get(videoPath);
  if (!ready) return () => {};
  readyVideos.delete(videoPath);
  readyVideos.set(videoPath, ready);
  const r = ready.registration;
  clearTimeout(r.showing);
  r.showing = undefined;
  if (r.open++ === 0) tell(r, true);
  return () => {
    if (--r.open > 0) return;
    tell(r, false);
    r.showing = setTimeout(() => {
      r.showing = undefined;
      if (r.bigHole) markDead(r, r.bigHole);
    }, SHOWING_OVER_MS);
    r.showing.unref();
  };
}
