/**
 * One list's search as its searchers share it (UsenetSearcher): its number, by which the newest list goes first in an
 * indexer's line; whether it was stopped, as nobody waits for it any more; and whether a request of it was never sent.
 * Such a list lacks an indexer for no fault of the indexer's, so it is shown and not kept.
 */
import { AsyncResource } from 'node:async_hooks';
import type { RequestFor } from './door.js';
import { line } from './line.js';

/** How many lists were searched for since the start. */
let lists = 0;

/** Told when a request begins to wait in an indexer's line, and when it no longer does. */
export type InLine = (waits: boolean) => void;

/** Survey's one-search-at-a-time gate: stops further pages and searches once a sure Source is in hand. */
export interface OneByOne {
  /** Whether a sure Source is already in hand (optionally with results just read from `indexer`). */
  enough(indexer?: string, found?: any[]): boolean;
  /** Run `fn` with `way` as `indexer`'s active search way, so page-level checks see how results were found. */
  asWay<T>(indexer: string, way: string, fn: () => Promise<T>): Promise<T>;
}

/** Run searches all at once, or one at a time while `oneByOne` is set, stopping as soon as it has enough. */
export async function runSearches<T>(
  tasks: (() => Promise<T>)[],
  oneByOne?: OneByOne,
  found?: (each: T) => [string, any[]] | undefined,
): Promise<T[]> {
  if (!oneByOne) return Promise.all(tasks.map(t => t()));
  const out: T[] = [];
  for (const t of tasks) {
    if (oneByOne.enough()) break;
    const got = await t();
    out.push(got);
    const seen = found?.(got);
    if (seen && oneByOne.enough(seen[0], seen[1])) break;
  }
  return out;
}

export class ListSearch {
  /** A request got no turn in an indexer's line in time, or was dropped as the list was stopped. */
  unasked = false;
  private dropped = false;

  /** `stop`: nobody waits for this list any more. `number`: the newest list has the highest; the later ask of its backups
   *  keeps the list's own. */
  constructor(private readonly stop?: AbortSignal, readonly number = ++lists, readonly oneByOne?: OneByOne) {}

  /**
   * One request of this list to an indexer, made by `ask`. A stopped list drops only what waits in a line, or may have
   * to: one that was sent has cost its turn, and without Rate limits its searches go on and it is kept for the next
   * opening. Once one was dropped the list can't be kept, so nothing more is asked for it.
   */
  async asking<T>(indexer: string, inLine: InLine, ask: (forList: RequestFor, stop: AbortSignal | undefined) => Promise<T>): Promise<T> {
    const { stop, number } = this;
    if (this.dropped || (stop?.aborted && line.mayWait(indexer))) throw stop!.reason;
    const cut = new AbortController();
    let waiting = false;
    const drop = () => { if (waiting && stop?.aborted) cut.abort(stop.reason); };
    const waits: InLine = w => { waiting = w; inLine(w); drop(); };
    stop?.addEventListener('abort', drop);
    try {
      return await ask({ what: 'list', list: number, inLine: waits }, stop && cut.signal);
    } finally {
      stop?.removeEventListener('abort', drop);
    }
  }

  /** Whether this request failed because the list was stopped; it is noted. */
  droppedBy(error: unknown): boolean {
    if (!this.stop?.aborted || error !== this.stop.reason) return false;
    this.dropped = this.unasked = true;
    return true;
  }

  /** The list was stopped and lacks what it did not ask for: nothing more is worth asking. */
  get over(): boolean { return this.dropped; }
}

/** The searches of some indexers that are still out, and which of them only wait for their turn in a line. */
export class StillOut {
  private out = 0;
  private inLine = 0;
  private onlyWaitsSince?: number;
  private onlyWaited = 0;
  private looks = false;
  private readonly tell?: () => void;

  /** `onlyLineLeft` is called when every search that was sent is answered and what is left only waits for its turn. */
  constructor(onlyLineLeft?: () => void) {
    this.tell = onlyLineLeft && AsyncResource.bind(onlyLineLeft);
  }

  /** Counts `work` as out until it settles; it says when it begins and ends to wait in a line. */
  async during<T>(work: (inLine: InLine) => Promise<T>): Promise<T> {
    let waiting = false, over = false;
    const inLine: InLine = waits => {
      if (over || waits === waiting) return;
      waiting = waits;
      this.inLine += waits ? 1 : -1;
      this.changed();
    };
    this.out++;
    this.changed();
    try {
      return await work(inLine);
    } finally {
      inLine(false);
      over = true;
      this.out--;
      this.changed();
    }
  }

  /** How long (ms) something was out and all of it only waited in a line. */
  get waitedMs(): number {
    return this.onlyWaited + (this.onlyWaitsSince === undefined ? 0 : Date.now() - this.onlyWaitsSince);
  }

  private get onlyWaits(): boolean { return this.out > 0 && this.out === this.inLine; }

  private changed(): void {
    if (this.onlyWaits) this.onlyWaitsSince ??= Date.now();
    else {
      this.onlyWaited = this.waitedMs;
      this.onlyWaitsSince = undefined;
    }
    if (!this.tell || this.looks) return;
    this.looks = true;
    // Looked at once what follows an answer has run: it may ask the next page, or by another name.
    setImmediate(() => { this.looks = false; if (this.onlyWaits) this.tell!(); });
  }
}
