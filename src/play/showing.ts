/**
 * A showing: one title on one Device profile, from its Ambush or its first press to its end. It has one hunt (the
 * session of playEntry.ts) and one set of limits (WalkLimits: 30 downloads, a refusing indexer skipped), whether the
 * viewer pressed Pulse Hunt or a list entry, and whether a video that went is hunted again. This file keeps what the
 * hunt and the presses share, by the hunt's key (the Pulse Hunt session key).
 *
 * - It is over once a press ended: its video was delivered, it got the failure video, or the player left. An Ambush
 *   that found nothing is not over: the press on its list goes on with its limits.
 * - Until its first press an Ambush downloads at most so many NZBs from each indexer (`ambushGrabsOf`). A press lifts
 *   that at once; what was downloaded counts in the 30.
 * - Only a new press (no self-redirect, no video that went) after that begins a new one, its limits new. They are made
 *   new when it first asks for anything, not when it only gets the video that is ready.
 * - What its checks found healthy outlives it, as long as the title's session may.
 */

import { config as globalConfig } from '../config/index.js';
import { AMBUSH_GRABS, SEARCH_CACHE_TTL_SECONDS } from '../config/fixedValues.js';
import { rateLimitsOf } from '../indexers/rateLimits.js';
import { WalkLimits } from './walk.js';
import type { ReleaseSource } from './types.js';

/** How long a press whose player never followed its self-redirect counts as open. */
const FOLLOW_MS = 10 * 60_000;

/** A Source as the hunts tell them apart: its first NZB link and its name. */
export const sourceKey = (c: { nzbUrl: string; title: string }): string => `${c.nzbUrl}\u0000${c.title}`;

/** The most NZBs an Ambush downloads from this indexer before a press: its own number (0: no limit), else AMBUSH_GRABS. */
export function ambushGrabsOf(indexer: string): number {
  const own = rateLimitsOf((globalConfig.indexers ?? []).find(i => i.name === indexer)?.rateLimits).ambushGrabs ?? AMBUSH_GRABS;
  return own === 0 ? Infinity : own;
}

export class Showing {
  readonly limits = new WalkLimits();
  /** Sources its hunt passes by though they are not dead: the clicked one while its own prepare is under way or after
   *  it could not be judged, and one whose video broke while it played. */
  readonly leftOut = new Set<string>();
  /** The Source of each Release whose NZB a check found healthy: the Backend holds it under that link. */
  readonly healthy = new Map<string, ReleaseSource>();
  /** The clicked Source that was still preparing when the hunt began beside it. */
  slow?: string;
  /** The clicked Source that failed: its press waits on the hunt from then on. */
  failed?: string;
  /** The hunt a press waited on found nothing: not begun again for the same press, whose player follows a self-redirect. */
  nothing = false;
  private known = false;
  /** A press came since it began: an Ambush of it is held to no number. */
  private pressed = false;
  /** What it delivered last, and at which `ci`: a request with a higher one says that video broke. */
  private delivered?: { source: string; ci: number };
  private over = false;
  private renew = false;
  /** When it answered with the self-redirect its player has not followed yet. */
  private redirectedAt?: number;
  private readonly open = new Set<object>();
  touchedAt = Date.now();

  /** A request of a press. `fresh`: neither a self-redirect nor sent back by a video that went. `clicked`: the Source it
   *  clicked. With `ci` above 0 in a showing nothing is known of (the app started again), that one has failed. */
  opened(request: object, { fresh, ci, clicked }: { fresh: boolean; ci: number; clicked?: string }): void {
    if (!this.known && ci > 0 && clicked) this.leftOut.add(clicked);
    this.known = true;
    this.pressed = true;
    this.limits.lift();
    if (this.strayed) this.over = true;
    if (!fresh) this.renew = false;
    else if (this.over) this.renew = true;
    if (!fresh && this.delivered && ci > this.delivered.ci) {
      this.leftOut.add(this.delivered.source);
      this.delivered = undefined;
    }
    this.over = false;
    this.redirectedAt = undefined;
    this.open.add(request);
    this.touchedAt = Date.now();
  }

  /** Something is about to be asked for: a new showing's limits are made new, for a hunt still under way too. */
  begin(): void {
    if (!this.renew) return;
    this.renew = false;
    this.limits.renew();
    this.leftOut.clear();
    this.slow = this.failed = this.delivered = undefined;
    this.nothing = false;
  }

  /** An Ambush begins it: a new showing when the last one is over. */
  ambushed(): void {
    if (this.strayed) {
      this.over = true;
      this.redirectedAt = undefined;
    }
    if (this.over) { this.renew = true; this.pressed = false; }
    this.over = false;
    this.begin();
    if (!this.pressed) this.limits.hold(ambushGrabsOf);
  }

  /** The request answers with a self-redirect: its player comes back. */
  redirected(request: object): void {
    this.open.delete(request);
    this.redirectedAt = Date.now();
    this.touchedAt = Date.now();
  }

  /** The press ended: its video is delivered (`source`, at `ci`), or the failure video. True when no other request of
   *  the showing is open. */
  ended(request: object, source?: { nzbUrl: string; title: string }, ci = 0): boolean {
    this.open.delete(request);
    this.over = true;
    this.touchedAt = Date.now();
    if (source) this.delivered = { source: sourceKey(source), ci };
    return this.open.size === 0;
  }

  /** The request's connection closed. True when the player left with it: it had no answer, and no other request of the
   *  showing is open or to come. */
  closed(request: object): boolean {
    if (!this.open.delete(request) || this.open.size > 0 || this.redirectedAt !== undefined) return false;
    this.over = true;
    return true;
  }

  get idle(): boolean { return this.open.size === 0; }
  get waitedOn(): boolean { return !this.idle || (this.redirectedAt !== undefined && !this.strayed); }
  /** Its player was to come back and has not: it left between two requests. Not by `touchedAt`, which any look renews. */
  private get strayed(): boolean { return this.redirectedAt !== undefined && Date.now() - this.redirectedAt > FOLLOW_MS; }
}

const showings = new Map<string, Showing>();

/** The showing of this key, made when there is none. One not touched for as long as a list's search lives is gone. */
export function showingOf(key: string): Showing {
  const now = Date.now();
  for (const [k, s] of showings) if (s.idle && now - s.touchedAt > SEARCH_CACHE_TTL_SECONDS * 1000) showings.delete(k);
  let s = showings.get(key);
  if (!s) showings.set(key, s = new Showing());
  s.touchedAt = now;
  return s;
}

/** Whether a press waits on this title now: a request of it is open, or its player is following a self-redirect. */
export function isWaitedOn(key: string): boolean {
  const s = showings.get(key);
  return s !== undefined && s.waitedOn;
}

/** The Source of the Release a check of this showing found healthy: its prepared video is kept under that link. */
export function healthySource(key: string | undefined, release: { nzbUrl: string; title: string }): ReleaseSource | undefined {
  return key ? showings.get(key)?.healthy.get(sourceKey(release)) : undefined;
}

/** Forget the showings no request is open for (`which`: these keys only). */
export function forgetShowings(which: (key: string) => boolean = () => true): void {
  for (const [key, s] of showings) if (which(key) && s.idle) showings.delete(key);
}
