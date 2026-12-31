/**
 * Holding a player's request open while its film can't be sent for a moment: the one place that says which
 * request is held, how long, and when the video is asked for again. The doorway (src/routes/play.ts) does the sending.
 *
 * - Only a viewer who was already sent bytes of the video is held. One error answer ends a film that plays, and so does
 *   another copy under the same address. A video asked for the first time goes to Regeneration at once: another copy
 *   helps there.
 * - Held is what may pass: the provider or the Yamata Reactor itself is away, or the Reactor is busy.
 * - A held player hears nothing until the same file goes on at the same byte. Between two tries nothing is open at the
 *   Backend, so a held request takes no stream's place and no connection of the provider's.
 * - Past the longest hold the video counts as given up for this viewer: its next request is not held again, until bytes
 *   of the video reach the viewer anew. While another of its streams of the video is open, it still plays.
 */

import { named } from '../utils/appLog.js';

/** In an object, so that a test can shorten them. */
export const holdTimes = {
  /** A player may give up on a request after 60 s without a byte (measured with mpv after a jump in an MKV: 50 s went
   *  well, 70 s did not). A dropped line is back in 15 to 30 s, and the provider's connections must be made anew. */
  longestMs: 45_000,
  firstTryMs: 1_000,
  /** The Yamata Reactor itself connects at most once a second to a provider that is away. */
  nextTryMs: 2_000,
  /** A viewer asking for a video's start again this long after its last byte begins a new showing. */
  newShowingMs: 60_000,
  /** How long a paused film still counts as playing. */
  pausedMs: 12 * 60 * 60_000,
};

/** A video a viewer was sent bytes of: its streams open now, and when the last one ended. */
interface Shown { open: number; endedAt: number }
const shown = new Map<string, Shown>();

/** The hold of one request. It may be held more than once: each time its stream breaks off. */
export class Hold {
  private until: number | undefined;
  private since = 0;
  /** The video as its viewer was sent it, once this request sent bytes of it. */
  private mine: Shown | undefined;
  private readonly key: string;

  /** `fromStart`: it asks from byte 0, as a new showing does too. */
  constructor(viewer: string, private readonly videoPath: string, private readonly fromStart: boolean) {
    this.key = `${viewer}\u0000${videoPath}`;
  }

  /** The request is held now. */
  get holding(): boolean { return this.until !== undefined; }

  /** How much of the longest hold is left. */
  get leftMs(): number { return this.until === undefined ? Infinity : Math.max(0, this.until - Date.now()); }

  /**
   * The video could not be sent: `status` is the Reactor's refusal, none when it gave no answer or broke off. True, after
   * a wait: ask for it again. False: the request is not held, was held long enough, or its player is `gone`.
   * `silentSince`: since when the player waits, its request's start or the break in the middle of an answer.
   */
  async tryAgain(status: number | undefined, silentSince: number, gone: AbortSignal): Promise<boolean> {
    if (gone.aborted || (status !== undefined && status !== 503)) return false;
    let wait = holdTimes.nextTryMs;
    if (this.until === undefined) {
      if (!this.isPlaying()) return false;
      this.since = Date.now();
      this.until = silentSince + holdTimes.longestMs;
      wait = holdTimes.firstTryMs;
      console.warn(`⏸️ The video can't be sent for a moment: the player's request is held — ${named(this.videoPath)}`);
    }
    if (wait >= this.leftMs) {
      console.warn(`⏹️ The video did not come back in ${this.heldSec()} s: given up — ${named(this.videoPath)}`);
      if ((shown.get(this.key)?.open ?? 0) <= (this.mine ? 1 : 0)) shown.delete(this.key);
      this.until = undefined;
      return false;
    }
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); gone.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, wait);
      gone.addEventListener('abort', done, { once: true });
    });
    return !gone.aborted;
  }

  /** Bytes of the video reach the viewer: a hold is over. */
  sent(): void {
    if (!this.mine) {
      const now = Date.now();
      for (const [k, v] of shown) if (v.open === 0 && now - v.endedAt > holdTimes.pausedMs) shown.delete(k);
      this.mine = shown.get(this.key) ?? { open: 0, endedAt: now };
      this.mine.open++;
      shown.set(this.key, this.mine);
    }
    if (this.until === undefined) return;
    console.log(`▶️ The video goes on after ${this.heldSec()} s — ${named(this.videoPath)}`);
    this.until = undefined;
  }

  /** The request is over. */
  end(): void {
    if (!this.mine) return;
    this.mine.open--;
    this.mine.endedAt = Date.now();
  }

  /** Whether the viewer is in the middle of the video. */
  private isPlaying(): boolean {
    const video = shown.get(this.key);
    if (!video) return false;
    return video.open > 0 || Date.now() - video.endedAt < (this.fromStart ? holdTimes.newShowingMs : holdTimes.pausedMs);
  }

  private heldSec(): number { return Math.round((Date.now() - this.since) / 1000); }
}
