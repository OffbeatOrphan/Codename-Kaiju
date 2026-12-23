/**
 * How the sending of one video went, to the millisecond, for the log.
 *
 * A player that stops for a moment leaves two questions: did the video come too late, or did the player stop by itself?
 * The doorway (src/routes/play.ts) tells the meter of every piece it hands on, so the log can answer the first one:
 *
 * - `stream_wait`, one line for each wait of LINE_FROM_MS or more, as it ends;
 * - `stream_end`, one line when the request ends: why, and all its waits, the shortest ones too.
 *
 * A wait is time the player could take more and nothing was there to send. Time its connection was full is the
 * player's own (`player_full_ms`) and never a wait. What a player does with the video it has cannot be seen from here.
 */
import { performance, type EventLoopUtilization } from 'node:perf_hooks';
import { logStep } from '../utils/stepTiming.js';

/** A wait this long gets a line of its own. Shorter ones are counted in `stream_end`. */
export const LINE_FROM_MS = 100;
/** The most lines of waits one stream writes: a bad evening at the provider must not fill the log. All are counted. */
export const MAX_WAIT_LINES = 50;
/** How many of a stream's longest waits `stream_end` names, each with its time. */
export const LONGEST_KEPT = 20;
/** A stream that ran this long also gets a line in plain words. */
const IN_WORDS_FROM_MS = 60_000;

/** `done`: all that was asked for was sent. `replaced`: the app ended it for the player's newer request. */
export type StreamEnd = 'done' | 'viewer_left' | 'replaced' | 'reactor_error';

/** What the Yamata Reactor was doing while the player waited. */
export interface ReactorNow { open: number; busy: number; missing?: number }

export interface StreamFacts {
  /** The request's number: ties a stream's lines together when the log holds no names. */
  stream: number;
  /** The video, for a log with names in it. */
  video: string;
  /** From the player's request to the video's first bytes. */
  firstByteMs: number;
  /** The whole video's size in bytes and length in seconds, when known. */
  size?: number;
  lengthSec?: number;
  /** Asks what the Reactor is doing. Never throws. */
  reactorNow?: () => Promise<ReactorNow | null>;
  /** A clock in milliseconds that only goes forward. */
  clock?: () => number;
}

interface Wait { t: string; ms: number; in_hand_sec?: number }

const tenth = (n: number): number => Math.round(n * 10) / 10;

export class StreamMeter {
  private readonly clock: () => number;
  private readonly startedAt: number;
  private bytes = 0;
  /** Since when the player waits for the video, or its connection is full. Never both. */
  private waitingSince: number | undefined;
  /** The app's own work so far, as the wait began. */
  private workBefore: EventLoopUtilization | undefined;
  private fullSince: number | undefined;
  private waitedMs = 0;
  private playerFullMs = 0;
  private readonly counts = { from_1_ms: 0, from_10_ms: 0, from_100_ms: 0, from_1_s: 0 };
  private longest: Wait[] = [];
  private lines = 0;
  private leastInHand: number | undefined;
  private behindMs = 0;
  private timer: NodeJS.Timeout | undefined;
  /** What the Reactor said during the wait that began at `since`. */
  private seen: { since: number; now?: ReactorNow } | undefined;
  /** Every byte asked for was handed on: nothing is waited for any more. */
  private allIn = false;
  /** The Reactor has not answered yet: it is asked one thing at a time. */
  private asking = false;
  private over = false;

  constructor(private readonly facts: StreamFacts) {
    this.clock = facts.clock ?? (() => performance.now());
    this.startedAt = this.clock();
    this.waitFrom(this.startedAt);
  }

  /** Bytes were handed to the player's connection; `full`: it takes no more for now. */
  sent(bytes: number, full: boolean): void {
    if (this.over) return;
    const now = this.clock();
    if (this.fullSince !== undefined) this.playerTookMore(now);
    this.endWait(now, true);
    this.bytes += bytes;
    if (full) this.fullSince = now;
    else this.waitFrom(now);
  }

  /** The player's connection takes more again. */
  drained(): void {
    if (this.over || this.fullSince === undefined) return;
    const now = this.clock();
    this.playerTookMore(now);
    this.waitFrom(now);
  }

  /** Every byte asked for has been handed on: there is nothing left to wait for. */
  allSent(): void {
    this.allIn = true;
    this.waitingSince = undefined;
  }

  /** The request ended. Writes its line, once. */
  end(why: StreamEnd): void {
    if (this.over) return;
    const now = this.clock();
    if (this.fullSince !== undefined) this.playerTookMore(now);
    this.endWait(now, false);
    this.over = true;
    clearTimeout(this.timer);
    const ranMs = now - this.startedAt;
    const { stream, video, firstByteMs } = this.facts;
    logStep({
      step: 'stream_end', ms: ranMs, ok: why !== 'reactor_error', why, stream, bytes: this.bytes,
      first_byte_ms: Math.round(firstByteMs), waited_ms: Math.round(this.waitedMs), player_full_ms: Math.round(this.playerFullMs),
      waits: this.counts, longest: this.longest,
      ...(this.leastInHand === undefined ? {} : { least_in_hand_sec: this.leastInHand }),
      ...(this.sentSec() === undefined ? {} : { behind_ms: Math.round(this.behindMs) }),
      ...this.playingTime(), video,
    });
    if (ranMs >= IN_WORDS_FROM_MS) console.log(this.inWords(why, ranMs));
  }

  private playerTookMore(now: number): void {
    this.playerFullMs += now - (this.fullSince ?? now);
    this.fullSince = undefined;
  }

  private waitFrom(now: number): void {
    if (this.allIn) return;
    this.waitingSince = now;
    this.workBefore = performance.eventLoopUtilization();
    // One timer that finds the wait of the moment, not one for each of a video's thousands of pieces.
    this.timer ??= setTimeout(() => this.look(), LINE_FROM_MS).unref();
  }

  /** Is this wait a long one? Then what the Reactor does is asked while it lasts. */
  private look(): void {
    this.timer = undefined;
    const since = this.waitingSince;
    if (since === undefined || this.seen?.since === since || this.lines >= MAX_WAIT_LINES) return;
    const left = LINE_FROM_MS - (this.clock() - since);
    if (left > 0) {
      this.timer = setTimeout(() => this.look(), Math.ceil(left)).unref();
      return;
    }
    const seen: { since: number; now?: ReactorNow } = { since };
    this.seen = seen;
    if (this.asking || !this.facts.reactorNow) return;
    this.asking = true;
    void this.facts.reactorNow().then((now) => { if (now) seen.now = now; }, () => {}).finally(() => { this.asking = false; });
  }

  private endWait(now: number, came: boolean): void {
    const since = this.waitingSince;
    this.waitingSince = undefined;
    if (since === undefined) return;
    const ms = now - since;
    this.waitedMs += ms;
    this.behindMs = Math.max(this.behindMs, this.behind(now));
    if (ms < 1) return;
    this.counts.from_1_ms++;
    if (ms >= 10) this.counts.from_10_ms++;
    if (ms >= 100) this.counts.from_100_ms++;
    if (ms >= 1000) this.counts.from_1_s++;
    const inHand = this.inHand(now);
    this.keep({ t: new Date(Date.now() - ms).toISOString(), ms: tenth(ms), ...(inHand === undefined ? {} : { in_hand_sec: inHand }) });
    if (ms < LINE_FROM_MS) return;
    if (inHand !== undefined) this.leastInHand = Math.min(inHand, this.leastInHand ?? inHand);
    if (++this.lines > MAX_WAIT_LINES) return;
    // Busy for most of the wait: the app held the video up itself, whatever the Reactor had ready.
    const busyMs = Math.min(ms, performance.eventLoopUtilization(this.workBefore).active);
    logStep({
      step: 'stream_wait', ms, ok: came, stream: this.facts.stream, into_ms: Math.round(since - this.startedAt), bytes: this.bytes,
      ...(inHand === undefined ? {} : { in_hand_sec: inHand }), app_busy_ms: Math.round(busyMs),
      ...(this.seen?.since === since ? this.seen.now : {}), video: this.facts.video,
    });
  }

  private keep(wait: Wait): void {
    if (this.longest.length === LONGEST_KEPT && wait.ms <= this.longest[LONGEST_KEPT - 1].ms) return;
    this.longest.push(wait);
    this.longest.sort((a, b) => b.ms - a.ms);
    if (this.longest.length > LONGEST_KEPT) this.longest.pop();
  }

  /** How much playing time the sent bytes are, by the video's average. */
  private sentSec(): number | undefined {
    const { size, lengthSec } = this.facts;
    return size && lengthSec ? (this.bytes / size) * lengthSec : undefined;
  }

  private playingTime(): { sent_sec?: number } {
    const sec = this.sentSec();
    return sec === undefined ? {} : { sent_sec: tenth(sec) };
  }

  /** How far the video fell behind a player that plays at normal speed: many short waits do that too, with no long one.
   *  Time the player was full is left out, as it lacked nothing then. */
  private behind(now: number): number {
    const sec = this.sentSec();
    return sec === undefined ? 0 : now - this.startedAt - this.playerFullMs - sec * 1000;
  }

  /** About how much playing time the player still holds: what it was sent, less all the time since the stream began. A
   *  pause leaves it more; a skip within what it holds, or a scene above the video's average, less. 0: it may have run dry. */
  private inHand(now: number): number | undefined {
    const sec = this.sentSec();
    return sec === undefined ? undefined : Math.max(0, tenth(sec - (now - this.startedAt) / 1000));
  }

  private inWords(why: StreamEnd, ranMs: number): string {
    const ended = { done: 'all of it was sent', viewer_left: 'the player left', replaced: 'the player asked anew', reactor_error: 'the Yamata Reactor broke off' }[why];
    const long = this.counts.from_100_ms;
    const hand = this.leastInHand === undefined ? '' : this.leastInHand > 0
      ? `; by estimate the player still had ${this.leastInHand} s of video at the least`
      : '; the player may have run out of video';
    const slow = this.behindMs < 1000 ? '' : `. The video came up to ${tenth(this.behindMs / 1000)} s later than it plays`;
    const waits = long === 0
      ? `never waited ${LINE_FROM_MS} ms for the video (longest wait ${this.longest[0]?.ms ?? 0} ms)`
      : `waited ${long} time${long === 1 ? '' : 's'} for the video, ${Math.round(this.longest[0].ms)} ms at the longest${hand}`;
    return `📼 Video stream ${this.facts.stream} ran ${Math.round(ranMs / 1000)} s (${ended}): it ${waits}${slow}`;
  }
}
