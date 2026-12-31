/**
 * The door: every request to an indexer goes through here (a search page, an NZB download, the capabilities, a test
 * search), and nowhere else (tests/unit/indexer-door.test.ts). In order: may the indexer be asked (cooldown.ts), a
 * turn in its line (line.ts), the request (src/indexerFetch.ts says how one is made safely), and what was answered,
 * told to the Cooldown and logged when it is no success (reply.ts). A request's time limit starts when it is sent.
 *
 * While the Survey is on no NZB is downloaded, whoever asks: that is refused here, so no path gets past it.
 *
 * An indexer is known by its name in the settings. One not saved yet has none: straight through, its refusals logged.
 */
import axios from 'axios';
import { configData } from '../config/schema.js';
import { fetchFromIndexer, indexerAxiosOptions } from '../indexerFetch.js';
import { cooldown } from './cooldown.js';
import { line } from './line.js';
import { logRefusal, replyOf, REPLY_START } from './reply.js';

export type RequestKind = 'search' | 'grab' | 'caps' | 'test';

/** What a request is for: a press; an Ambush, until its `pressed` aborts, as a press then waits on it; a list, the
 *  newest with the highest number, told when its request begins to wait in the indexer's line and when it no longer does
 *  (`inLine`, never called for one that gets its turn at once); a page of the settings, or the app's own upkeep. */
export type RequestFor =
  | { what: 'press' }
  | { what: 'ambush'; pressed?: AbortSignal }
  | { what: 'list'; list: number; inLine?: (waits: boolean) => void }
  | { what: 'page' };

export interface DoorRequest {
  indexer?: string;
  kind: RequestKind;
  for: RequestFor;
  /** Aborted: the caller no longer waits. The request is cut off, or never sent, and rejects with the stop's reason. */
  stop?: AbortSignal;
  headers?: Record<string, string>;
  /** Asked with another key or address than the saved ones: the Cooldown is neither asked nor told. */
  notAsSaved?: boolean;
  /** The owner added the indexer at a local address (indexerPlace.ts). */
  local?: boolean;
  /** How long it may take once it is sent (ms). */
  timeoutMs: number;
}

/** The indexer may not be asked now: a plain failure, `message` saying why. */
export class IndexerNotAskedError extends Error {
  constructor(message: string) { super(message); this.name = 'IndexerNotAskedError'; }
}

/** How long a refusal's words are waited for: its status has already said that it is one. */
const REFUSAL_WORDS_MS = 1_000;

/** The Survey is on: no NZB is downloaded. Neither the indexer nor the Source is at fault, as nobody was asked. */
const surveyRefuses = (kind: RequestKind) =>
  kind === 'grab' && configData.survey === true ? new IndexerNotAskedError('Survey is on, so nothing is downloaded') : undefined;

/** Those that wait in a line look again whether they may still go. */
const waiting = new Set<() => void>();
/** The Survey was switched on: the downloads that wait in a line leave it now, unsent and not counted for the day. */
export function surveyBegan(): void {
  for (const look of [...waiting]) look();
}

/**
 * Lets a request in: past the Cooldown and the line. The Cooldown is asked again once the turn came, and one that begins
 * while the request waits ends the waiting. `leave` gives the turn back; only the first call counts.
 */
async function enter(asked: DoorRequest): Promise<{ sentAt: number; leave: () => void }> {
  const { indexer, kind, stop, timeoutMs } = asked;
  stop?.throwIfAborted();
  const refused = surveyRefuses(kind);
  if (refused) throw refused;
  if (indexer === undefined) return { sentAt: Date.now(), leave: () => {} };
  const heldBack = (hasTurn: boolean, claim = false) => {
    const survey = surveyRefuses(kind);
    if (survey) return survey;
    const may = asked.notAsSaved ? { go: true as const } : cooldown.mayAsk(indexer, kind, asked, hasTurn, claim);
    return may.go ? undefined : new IndexerNotAskedError(may.why);
  };
  let done = () => {};
  let left = false;
  const leave = () => { if (!left) { left = true; cooldown.ended(indexer, kind, asked); done(); } };
  const wait = new AbortController();
  const onStop = () => wait.abort(stop!.reason);
  stop?.addEventListener('abort', onStop, { once: true });
  const look = () => { const held = heldBack(true, false); if (held) wait.abort(held); };
  const unhook = cooldown.onRefusal(indexer, look);
  waiting.add(look);
  try {
    const held = heldBack(false, false);
    if (held) throw held;
    done = await line.waitForTurn({ indexer, kind, for: asked.for, timeoutMs, stop: wait.signal, beforeTurn: () => heldBack(true, true) });
    wait.signal.throwIfAborted();
    const heldNow = heldBack(true, true);
    if (heldNow) throw heldNow;
    return { sentAt: Date.now(), leave };
  } catch (err) {
    leave();
    throw err;
  } finally {
    unhook();
    waiting.delete(look);
    stop?.removeEventListener('abort', onStop);
  }
}

function heard(asked: DoorRequest & { names?: string[] }, sentAt: number, url: string, params: Record<string, unknown> | undefined, status: number, headers: Map<string, string>, body: string, finalUrl?: string): void {
  const reply = replyOf(status, headers, body);
  logRefusal(reply, { indexer: asked.indexer, kind: asked.kind, names: asked.names, url, finalUrl, params });
  if (asked.indexer !== undefined && !asked.notAsSaved) cooldown.answered(asked.indexer, asked.kind, reply, sentAt, url, params, finalUrl);
}

export const finalUrlOf = (res: { request?: { res?: { responseUrl?: unknown } } } | undefined): string | undefined =>
  typeof res?.request?.res?.responseUrl === 'string' ? res.request.res.responseUrl : undefined;

/** A signal that aborts with the stop, and with a TimeoutError after `ms`, counted from now. */
function cutAfter(ms: number | undefined, stop: AbortSignal | undefined) {
  const cut = new AbortController();
  if (stop?.aborted) {
    cut.abort(stop.reason);
    return { signal: cut.signal, end: () => {} };
  }
  const onStop = () => cut.abort(stop!.reason);
  stop?.addEventListener('abort', onStop, { once: true });
  const timer = ms === undefined ? undefined : setTimeout(() => cut.abort(new DOMException(`no answer in ${ms / 1000} s`, 'TimeoutError')), ms);
  return { signal: cut.signal, end: () => { clearTimeout(timer); stop?.removeEventListener('abort', onStop); } };
}

const headerMap = (headers: object) => new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)]));

/**
 * A search page or the capabilities: the body and final URL of a good answer. Any other answer, and a request that got
 * none, rejects as axios says it. `wholeMs`: the most the whole answer may take (defaults to `timeoutMs`), past which
 * it rejects with a TimeoutError.
 */
export async function askThroughDoor(url: string, asked: DoorRequest & { params: Record<string, unknown>; wholeMs?: number }): Promise<{ body: string; finalUrl?: string }> {
  const { params, headers, timeoutMs, wholeMs, local = false, stop } = asked;
  const { sentAt, leave } = await enter(asked);
  const cut = cutAfter(wholeMs ?? timeoutMs, stop);
  try {
    cut.signal.throwIfAborted();
    const response = await axios.get<string>(url, {
      params, headers, timeout: timeoutMs, signal: cut.signal,
      transformResponse: (body: unknown) => body, // as it was sent: axios would make an object of JSON
      ...indexerAxiosOptions(url, local),
    });
    const finalUrl = finalUrlOf(response);
    heard(asked, sentAt, url, params, response.status, headerMap(response.headers), response.data, finalUrl);
    return { body: response.data, finalUrl };
  } catch (err) {
    if (cut.signal.aborted) throw cut.signal.reason;
    const refused = axios.isAxiosError(err) ? err.response : undefined;
    if (refused) heard(asked, sentAt, url, params, refused.status, headerMap(refused.headers), typeof refused.data === 'string' ? refused.data : '', finalUrlOf(refused));
    throw err;
  } finally {
    cut.end();
    leave();
  }
}

export type DoorFetchOptions = DoorRequest & {
  /** Bytes read at most, and whether the first address itself must be a local one (src/indexerFetch.ts). */
  maxBytes?: number;
  firstHopLocal?: boolean;
  /** Names the indexer's words could repeat (the release's). */
  names?: string[];
  /** Told as it is sent, its wait in the line over. */
  onSent?: () => void;
};

export interface DoorAnswer {
  ok: boolean;
  status: number;
  statusText: string;
  /** The final URL reached after any redirects. */
  url?: string;
  /** The whole body of a good answer, still within the time limit; of any other, its start. */
  text: () => Promise<string>;
}

/**
 * An NZB or a test search: the answer, whatever its status. A good one keeps its turn in the line until its body was
 * read (`text`, which every caller calls) or its time ran out. Of any other the start is read here, and its connection
 * let go. Rejects as fetchFromIndexer does; past the time limit with a TimeoutError.
 */
export async function fetchThroughDoor(url: string, asked: DoorFetchOptions): Promise<DoorAnswer> {
  const { headers, maxBytes = Infinity, local, firstHopLocal, timeoutMs, stop } = asked;
  const { sentAt, leave } = await enter(asked);
  asked.onSent?.();
  const cut = cutAfter(timeoutMs, stop);
  const end = () => { cut.end(); leave(); };
  cut.signal.addEventListener('abort', end, { once: true });
  try {
    cut.signal.throwIfAborted();
    const answer = await fetchFromIndexer(url, { headers, maxBytes, local, firstHopLocal, signal: cut.signal });
    const { ok, status, statusText, url: finalUrl } = answer;
    const hear = (body: string) => heard(asked, sentAt, url, undefined, status, answer.headers, body, finalUrl);
    if (!ok) {
      const start = await answer.start(Math.min(REPLY_START, maxBytes), REFUSAL_WORDS_MS);
      try { hear(start); } finally { end(); }
      return { ok, status, statusText, url: finalUrl, text: async () => start };
    }
    return {
      ok, status, statusText, url: finalUrl,
      text: async () => {
        try {
          const body = await answer.text();
          hear(body);
          return body;
        } finally { end(); }
      },
    };
  } catch (err) {
    end();
    throw err;
  }
}
