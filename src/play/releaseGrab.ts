/**
 * A Release's NZB: which indexer it is fetched from, and the Walk's grab of it. One path for
 * The Play entry's Walk (playEntry.ts) and a clicked list entry (streamHandler.ts), so both grab a Release alike.
 *
 * - The NZB is fetched from the indexer whose recent NZB downloads were fastest (Codename: Kaiju's stats), a tie going to
 *   the indexer listed first (`nzbOrder`).
 * - When that fetch fails, the Release's Source on the next indexer is fetched. An indexer that refuses (a
 *   limit, an outage, refused credentials) is named in the answer, so the Walk skips it for the rest of the walk; a link
 *   the indexer took down (a 404 or code 300, LinkGoneError) is that Source's alone (a `linkOnly` dead mark,
 *   sourceMemory.ts). A bad NZB is the upload's: the Release is bad, and no other indexer is asked for it.
 * - Before a press an indexer at its number of downloads (`BeforePress`) is passed by, for the Release's next one, unless
 *   its NZB is here already. It has not refused, and the Release is not bad for it.
 * - An indexer whose line gave the download no turn in time (NoTurnError) was not asked: it is neither skipped from then
 *   on nor is the Release bad for it, and the next Source is tried. Such a download is not counted before a press.
 * - An NZB the check found a hole in is that indexer's Source's alone too (`markSourceAlone`): the caller grabs
 *   the Release again, which passes that Source by.
 * - The grab counts once against the Walk's 30, however many indexers it asks: the caller counts it, unless its first
 *   NZB needs no download (`grabIsFree`).
 */

import { config as globalConfig } from '../config/index.js';
import type { RequestFor } from '../indexers/door.js';
import { walkGrab, neverAsked, nzbNeedsNoDownload, LinkGoneError } from '../backends/nzbGrab.js';
import { isSourceFailure, type sourceFailure } from '../backends/types.js';
import { NoTurnError } from '../indexers/line.js';
import { LineDownError } from '../indexers/lineDown.js';
import { recentNzbDownloadMs } from '../statsTracker.js';
import { recall, remember, sourcesOf, type RememberedSource } from './sourceMemory.js';
import type { PlayContext } from './playContext.js';
import type { ReleaseSource } from './types.js';

/** What the order goes by: an indexer's recent NZB download time (undefined: none), and the indexers as listed. */
export interface NzbOrderBy {
  downloadMs: (indexer: string) => number | undefined;
  listed: readonly string[];
}

/**
 * A Release's Sources in the order their NZB is fetched: fastest recent NZB downloads first; an indexer with none comes
 * after the measured ones; a tie goes to the indexer listed first, then the Release's own order.
 */
export function nzbOrder<T extends { indexerName?: string }>(sources: readonly T[], by: NzbOrderBy): T[] {
  const place = (s: T) => {
    const i = by.listed.indexOf(s.indexerName ?? '');
    return i < 0 ? by.listed.length : i;
  };
  return sources
    .map((s, i) => ({ s, i, ms: by.downloadMs(s.indexerName ?? ''), place: place(s) }))
    .sort((a, b) => Number(a.ms === undefined) - Number(b.ms === undefined)
      || (a.ms ?? 0) - (b.ms ?? 0) || a.place - b.place || a.i - b.i)
    .map(x => x.s);
}

/** Codename: Kaiju's own order: its stats and its indexer list. */
const appOrder = (): NzbOrderBy => ({
  downloadMs: recentNzbDownloadMs,
  listed: (globalConfig.indexers ?? []).map(i => i.name),
});

/** The Source whose NZB a grab fetched, and the indexers that refused it on the way. */
export interface ReleaseGrabbed {
  source: ReleaseSource;
  refused: string[];
}

/** An Ambush's number of downloads from each indexer (WalkLimits): whether one gave all it may before a press, and the
 *  count of an NZB about to be asked of it, true when that is its last one, taken back when it never was (`notAsked`). */
export interface BeforePress {
  isFull: (indexer: string) => boolean;
  downloads: (indexer: string) => boolean;
  notAsked: (indexer: string) => void;
}

/**
 * A grab of a Release that fetched no NZB (grabRelease). `refused`: the indexers that refused on the way,
 * for the Walk to skip. A bad Release (every Source tried gone and none passed by, or a bad NZB) is a Source failure
 * (`isBadSource`, from the Walk's grab: `badGrab`), its message the last failure's; otherwise a plain error.
 */
export class ReleaseGrabError extends Error {
  readonly isBadSource: boolean;
  readonly badGrab: boolean;
  readonly isTimeout = false;
  readonly isEpisodeSpecific = false;
  /**
   * `linkGone`: a bad Release only because every Source tried said its link is gone (LinkGoneError). Each was marked
   * dead on its own (`linkOnly`), so a late copy of the Release on another indexer is still worth a grab.
   * `held`: no indexer was asked, as those left gave all they may before a press.
   * `noTurn`: the indexers whose lines gave it no turn in time.
   */
  constructor(message: string, readonly refused: string[], badRelease: boolean, readonly linkGone = false, readonly held = false, readonly noTurn: readonly string[] = []) {
    super(message);
    this.name = 'ReleaseGrabError';
    this.isBadSource = this.badGrab = badRelease;
  }
}

/** The Release a grab takes: a Walk's candidate, or the Source a clicked list entry plays. */
export type GrabbedRelease = RememberedSource & { indexerName?: string };

/**
 * The Walk's grab of a Release: its Sources' NZBs in `nzbOrder`, until one is fetched (kept for the check and the
 * prepare, walkGrab). Passes by a Source remembered dead, one whose indexer the Walk `skips`, and one whose indexer is
 * at its number `beforePress` (a press's own grab gives none, and is never held back). Throws a
 * ReleaseGrabError when none was fetched; a stop is thrown as it came.
 */
export async function grabRelease(
  release: GrabbedRelease,
  opts: { play?: PlayContext; skips?: (indexer: string) => boolean; beforePress?: BeforePress; logPrefix?: string; stop?: AbortSignal; asker?: RequestFor } = {},
): Promise<ReleaseGrabbed> {
  const { play, skips, beforePress, logPrefix = '', stop, asker } = opts;
  const all = sourcesOf(release).map(s => ({ ...s, indexerName: s.indexerName ?? '' }));
  const order = nzbOrder(all, appOrder());
  const refused: string[] = [], noTurn: string[] = [];
  let passedBy = false;
  let held = false;
  let badNzb = false;
  let last: Error | undefined;
  for (const [n, s] of order.entries()) {
    if (all.length > 1 && recall(s, play).dead) { passedBy = true; continue; }
    if (skips?.(s.indexerName) || refused.includes(s.indexerName) || noTurn.includes(s.indexerName)) { passedBy = true; continue; }
    if (isAtNumber(s, beforePress)) { passedBy = held = true; continue; }
    const counted = beforePress !== undefined && !nzbNeedsNoDownload(s.nzbUrl);
    if (counted && beforePress.downloads(s.indexerName)) {
      console.log(`${logPrefix}⏭️ ${s.indexerName} gave all the NZBs it may before a press: passed by until then`);
    }
    try {
      await walkGrab(s.nzbUrl, s.title, { logPrefix, indexerName: s.indexerName, stop, asker });
      return { source: s, refused };
    } catch (err) {
      if (counted && neverAsked(err)) beforePress.notAsked(s.indexerName);
      // A stop: no other Source is tried, but one found bad as it came is still marked.
      if (stop?.aborted && !isSourceFailure(err)) throw err;
      last = err as Error;
      // The line stayed down for as long as it is waited for: none of its indexers is asked again in this Walk. A Source
      // on the other line (at home, or on the internet) still is.
      if (err instanceof LineDownError) refused.push(...err.indexers);
      else if (err instanceof NoTurnError) noTurn.push(s.indexerName);
      else if (!isSourceFailure(err)) refused.push(s.indexerName);
      else if (!(err instanceof LinkGoneError)) { badNzb = true; break; } // the upload's own fault: no other indexer has a good copy
      // Gone on this indexer: that Source's own mark, so the next play starts at another indexer, and a copy of the
      // Release found later on another indexer is not dead with it (a Release whose every Source is marked is).
      else remember({ source: s, play, dead: err, everyEpisode: true, linkOnly: true });
      if (stop?.aborted) { passedBy = n < order.length - 1; break; }
      if (n < order.length - 1) console.log(`${logPrefix}↪️ ${s.indexerName}'s NZB not fetched (${(err as Error).message}): trying the Release's other Sources`);
    }
  }
  // A gone Source beside a refusal, or beside one passed by, is no bad Release.
  const bad = badNzb || (last !== undefined && refused.length === 0 && noTurn.length === 0 && !passedBy);
  const why = held ? 'its indexers gave all they may before a press' : 'its indexers refused earlier in this Walk';
  throw new ReleaseGrabError(last?.message ?? `every Source of the Release was passed by: ${why}`, refused, bad, bad && !badNzb, held && last === undefined, noTurn);
}

/** The Source's NZB would be a download, of an indexer that gave all it may before a press. */
const isAtNumber = (s: { nzbUrl: string; indexerName?: string }, beforePress: BeforePress | undefined): boolean =>
  beforePress?.isFull(s.indexerName ?? '') === true && !nzbNeedsNoDownload(s.nzbUrl);

/** Whether a grab of the Release now (grabRelease) would ask no indexer only because those left are at their number: it
 *  is tried after a press. */
export function heldBack(release: GrabbedRelease, play: PlayContext | undefined, skips: (indexer: string) => boolean, beforePress: BeforePress): boolean {
  const all = sourcesOf(release);
  let held = false;
  for (const s of all) {
    if (skips(s.indexerName ?? '') || (all.length > 1 && recall(s, play).dead)) continue;
    if (!isAtNumber(s, beforePress)) return false;
    held = true;
  }
  return held;
}

/** Whether a grab of the Release now (grabRelease) begins with an NZB that is here or already being downloaded, as when
 *  the Ambush grabbed what is clicked: it is no download of its own, so it is not counted. */
export function grabIsFree(release: GrabbedRelease, play: PlayContext | undefined, skips?: (indexer: string) => boolean, beforePress?: BeforePress): boolean {
  const all = sourcesOf(release);
  const first = nzbOrder(all, appOrder()).find(s => !(all.length > 1 && recall(s, play).dead) && !skips?.(s.indexerName ?? '') && !isAtNumber(s, beforePress));
  return first !== undefined && nzbNeedsNoDownload(first.nzbUrl);
}

/**
 * The check blocked one indexer's NZB of a Release for a fault of that NZB alone (`dead`, for one episode or for all):
 * remember that Source dead, not the Release's others. Returns the indexers whose Sources of the Release are not dead.
 */
export function markSourceAlone(release: GrabbedRelease, source: RememberedSource, play: PlayContext | undefined, dead: ReturnType<typeof sourceFailure>): string[] {
  remember({ source, play, dead, everyEpisode: !dead.isEpisodeSpecific, linkOnly: true });
  return indexersLeft(release, play);
}

/** The same after a grab failed with `err`, without those whose lines gave it no turn in time: the hunt goes on with its
 *  next Source, and does not wait there again for this one. */
export function leftAfter(err: unknown, release: GrabbedRelease, play: PlayContext | undefined): string[] {
  const noTurn = err instanceof ReleaseGrabError ? err.noTurn : [];
  return indexersLeft(release, play).filter(i => !noTurn.includes(i));
}

/** The indexers whose Sources of the Release are not dead. */
export function indexersLeft(release: GrabbedRelease, play: PlayContext | undefined): string[] {
  return sourcesOf(release).filter(s => !recall({ nzbUrl: s.nzbUrl, title: s.title }, play).dead).map(s => s.indexerName ?? '');
}

/** A grab's error says every Source tried had its link gone, each marked dead on its own (grabRelease). */
export function linkGone(err: unknown): boolean {
  return err instanceof ReleaseGrabError && err.linkGone;
}

/** A grab's error says no indexer was asked, as those left are at their number before a press (grabRelease). */
export function wasHeld(err: unknown): boolean {
  return err instanceof ReleaseGrabError && err.held;
}

/** The indexers a grab's error says refused (grabRelease); none for any other error. */
export function refusedBy(err: unknown): string[] {
  return err instanceof ReleaseGrabError ? err.refused : [];
}
