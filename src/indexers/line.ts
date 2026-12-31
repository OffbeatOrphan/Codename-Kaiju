/**
 * The line: a request to a saved indexer waits here for its turn, after the Cooldown let it by and before it is sent
 * (door.ts). Each indexer has its own, for the whole app, and only its Rate limits make anyone wait: the burst and the
 * requests per minute (a bucket that fills up again at an even pace), and how many are under way at once. They are read
 * from the settings each time a turn is given, so a changed number holds for those that wait too.
 *
 * Who goes first is looked at again at every free turn: a press's downloads, other downloads, the newest list's searches
 * (the capabilities and test searches beside them), older lists' searches; within each, first come first served. One
 * that is stopped leaves the line unsent. One waits at most as long as it may take once sent, then it is given up
 * unsent (NoTurnError): the indexer was not asked, so that says nothing of it.
 *
 * Every request counts for the day as it gets its turn, limits or not (dayCounts.ts). Once the user's own limit for the day
 * is reached, the others of that kind leave the line unsent.
 */
import { getIndexers } from '../config/index.js';
import { dayCounts } from './dayCounts.js';
import { IndexerNotAskedError, type RequestFor, type RequestKind } from './door.js';
import { rateLimitsOf, type RateLimits } from './rateLimits.js';
import { onIndexerRename } from './state.js';

export interface TurnAsked {
  indexer: string;
  kind: RequestKind;
  for: RequestFor;
  /** How long the request may take once it is sent (ms), and the longest it waits here. */
  timeoutMs: number;
  /** The caller no longer waits for the request. */
  stop?: AbortSignal;
  /** Checked right before a turn is granted (and before any rate-limit token or day count is spent). Returning an error drops the request unsent. */
  beforeTurn?: () => Error | undefined;
}

/** No turn came in time: nothing was sent. The code is a time-out's, as the search code knows an indexer that gave no
 *  answer by it. */
export class NoTurnError extends Error {
  readonly code = 'ECONNABORTED';
  constructor(message: string) { super(message); this.name = 'NoTurnError'; }
}

const WORDS: Record<RequestKind, string> = { search: 'a search', grab: 'an NZB download', caps: 'a capabilities request', test: 'a test search' };
const MINUTE_MS = 60_000;
/** The settings are looked at again this often while a request waits. */
const LOOK_AGAIN_MS = 1_000;

const limitsOf = (indexer: string): RateLimits => rateLimitsOf(getIndexers().find(i => i.name === indexer)?.rateLimits);
/** Whether these limits make requests take turns at all. */
const takesTurns = ({ perMinute, maxConcurrent }: RateLimits): boolean => perMinute !== undefined || maxConcurrent !== undefined;

function placeOf({ kind, for: who }: TurnAsked, topList: number): number {
  if (kind === 'grab') return who.what === 'press' || (who.what === 'ambush' && who.pressed?.aborted) ? 0 : 1;
  return who.what === 'list' && who.list < topList ? 3 : 2;
}

interface Waiting { asked: TurnAsked; go: () => void; drop: (why: string | Error) => void }

class IndexerLine {
  /** How much of the burst is used up: it goes down at the pace of the requests per minute. */
  private used = 0;
  private usedAt = 0;
  private readonly underWay = new Set<symbol>();
  private waiting: Waiting[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private indexer: string) {}

  rename(to: string): void { this.indexer = to; }

  get waits(): number { return this.waiting.length; }

  waitForTurn(asked: TurnAsked): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const since = Date.now();
      const { stop, kind, for: who, timeoutMs } = asked;
      let waited = false;
      let limit: ReturnType<typeof setTimeout> | undefined;
      const say = (what: string) => console.log(`⏳ ${this.indexer.replace(/\s+/g, ' ')}: ${WORDS[kind]} ${what}`);
      const seconds = () => `${((Date.now() - since) / 1000).toFixed(1)} s`;
      const leave = () => {
        clearTimeout(limit);
        stop?.removeEventListener('abort', onStop);
        this.waiting = this.waiting.filter(w => w !== mine);
        if (waited && who.what === 'list') who.inLine?.(false);
      };
      const onStop = () => {
        leave();
        const { reason } = stop!;
        say(reason instanceof IndexerNotAskedError ? `left the line after ${seconds()}: ${reason.message}` : `was not sent, as nobody waits for it any more (${seconds()} in line)`);
        reject(reason);
        this.serve();
      };
      const mine: Waiting = {
        asked,
        go: () => {
          leave();
          if (waited) say(`waited ${seconds()} for its turn`);
          const turn = Symbol(kind);
          this.underWay.add(turn);
          dayCounts.count(this.indexer, kind);
          resolve(() => { this.underWay.delete(turn); this.serve(); });
          this.dropFull();
        },
        drop: why => {
          leave();
          const text = typeof why === 'string' ? why : why.message;
          if (waited) say(`left the line after ${seconds()}: ${text}`);
          reject(typeof why === 'string' ? new IndexerNotAskedError(`${this.indexer} was not asked: ${why[0].toLowerCase()}${why.slice(1)}`) : why);
        },
      };
      this.waiting.push(mine);
      this.serve();
      if (!this.waiting.includes(mine)) return;
      waited = true;
      if (who.what === 'list') who.inLine?.(true);
      stop?.addEventListener('abort', onStop, { once: true });
      limit = setTimeout(() => {
        leave();
        say(`was not sent, as no turn came in ${seconds()}`);
        reject(new NoTurnError(`no turn in the line of ${this.indexer} in ${timeoutMs / 1000} s, so it was not asked`));
        this.serve();
      }, timeoutMs);
    });
  }

  /** Gives every turn that is free now, and looks again when the next one may be. */
  private serve(): void {
    clearTimeout(this.timer);
    this.dropFull();
    const limits = limitsOf(this.indexer);
    while (this.waiting.length > 0) {
      const wait = this.untilFree(limits);
      if (wait > 0) {
        this.timer = setTimeout(() => this.serve(), Math.min(wait, LOOK_AGAIN_MS));
        return;
      }
      let topList = 0;
      for (const { asked: { for: who } } of this.waiting) if (who.what === 'list' && who.list > topList) topList = who.list;
      const next = this.waiting.reduce((first, w) => (placeOf(w.asked, topList) < placeOf(first.asked, topList) ? w : first));
      const refused = next.asked.beforeTurn?.();
      if (refused) { next.drop(refused); continue; }
      if (limits.perMinute !== undefined) this.used++;
      next.go();
    }
  }

  /** Those of a kind whose day is used up, by the user's own limit, leave unsent. */
  private dropFull(): void {
    for (const w of this.waiting) {
      const why = dayCounts.full(this.indexer, w.asked.kind);
      if (why) w.drop(why);
    }
  }

  /** How long until a turn is free (ms): 0 now, Infinity when an answer must be read first. */
  private untilFree({ burst = 1, perMinute, maxConcurrent }: RateLimits): number {
    const now = Date.now();
    this.used = perMinute === undefined ? 0 : Math.max(0, this.used - Math.max(0, now - this.usedAt) * perMinute / MINUTE_MS);
    this.usedAt = now;
    if (maxConcurrent !== undefined && this.underWay.size >= maxConcurrent) return Infinity;
    const over = perMinute === undefined ? 0 : this.used + 1 - burst;
    return over <= 1e-9 ? 0 : Math.ceil(over * MINUTE_MS / perMinute!);
  }
}

const lines = new Map<string, IndexerLine>();
onIndexerRename((from, to) => {
  const its = lines.get(from);
  if (!its) return;
  lines.delete(from);
  its.rename(to);
  lines.set(to, its);
});
function lineOf(indexer: string): IndexerLine {
  let its = lines.get(indexer);
  if (!its) lines.set(indexer, its = new IndexerLine(indexer));
  return its;
}

/** In an object, so that a test can put another in its place. */
export const line = {
  /** Resolves when the request may be sent, with the `done` the door calls once when its answer was read or it failed.
   *  Rejects with the stop's reason, or with a NoTurnError when it waited too long. */
  async waitForTurn(asked: TurnAsked): Promise<() => void> {
    asked.stop?.throwIfAborted();
    return lineOf(asked.indexer).waitForTurn(asked);
  },
  /** How many requests wait for a turn at this indexer now. */
  waitingFor: (indexer: string): number => lines.get(indexer)?.waits ?? 0,
  /** Whether a search of this indexer may have to wait for its turn, by its Rate limits now. */
  mayWait: (indexer: string): boolean => takesTurns(limitsOf(indexer)),
};
