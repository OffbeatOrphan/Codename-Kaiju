/**
 * The search cache: the same question to the same indexer is asked once in 30 minutes, for the whole app. It stands
 * before the door (searchPage.ts asks through it), so a kept answer takes no turn in the line and is no request in any
 * count. Equal questions asked at the same moment share one request, stopped only when nobody waits for it any more.
 *
 * Only good answers are kept, an empty one too; who sends the request says whether its answer was good. An answer is
 * kept as bytes and read anew for each asker, so what one does to its list never reaches another's. In memory only.
 */
import { deserialize, serialize } from 'node:v8';
import { SEARCH_ANSWER_TTL_SECONDS } from '../config/fixedValues.js';
import { limits } from '../limits.js';
import type { RequestFor } from './door.js';

/** Where an answer came from: this asker's own request, one already under way for another, or memory. */
export type AnswerFrom = 'sent' | 'joined' | 'kept';

/** What the request of all who share it is for, and what stops it. */
export interface SharedRequest { for: RequestFor; stop: AbortSignal }

interface UnderWay {
  request: SharedRequest;
  cut: AbortController;
  waiting: number;
  answer: Promise<Buffer>;
  /** Whether it waits in the indexer's line, and who of its askers is told so (RequestFor's `inLine`). */
  inLine: boolean;
  tell: Set<(waits: boolean) => void>;
}

interface Kept { answer: Buffer; bytes: number; until: number; timer: NodeJS.Timeout }

const underWay = new Map<string, UnderWay>();
/** The oldest first: all are kept equally long, so the first is the next to go. */
const kept = new Map<string, Kept>();
let keptBytes = 0;

function forget(key: string): void {
  const entry = kept.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  kept.delete(key);
  keptBytes -= entry.bytes;
}

function keep(key: string, read: Buffer): void {
  const bytes = read.length + key.length;
  forget(key);
  if (bytes > limits.searchCacheBytes) return;
  for (const oldest of kept.keys()) {
    if (keptBytes + bytes <= limits.searchCacheBytes) break;
    forget(oldest);
  }
  // A copy of its exact size: `serialize` leaves room behind its bytes.
  const answer = Buffer.allocUnsafeSlow(read.length);
  read.copy(answer);
  const ms = SEARCH_ANSWER_TTL_SECONDS * 1000;
  kept.set(key, { answer, bytes, until: Date.now() + ms, timer: setTimeout(() => forget(key), ms).unref() });
  keptBytes += bytes;
}

/** The kept answer, while its time lasts: a computer that slept wakes with its timers late. */
function keptAnswer(key: string): Buffer | undefined {
  const entry = kept.get(key);
  if (entry && Date.now() >= entry.until) forget(key);
  return kept.get(key)?.answer;
}

/**
 * THE PLACE where a newer list joins a request that may still wait in the line for an older one. `request.for` is the
 * object the door hands to the line (`TurnAsked.for`), so a line that reads it when it picks who goes next sees the
 * newer list's number.
 */
function joinedBy({ request, inLine, tell }: UnderWay, asker: RequestFor): void {
  if (asker.what !== 'list') return;
  if (request.for.what === 'list') request.for.list = Math.max(request.for.list, asker.list);
  if (!asker.inLine) return;
  tell.add(asker.inLine);
  if (inLine) asker.inLine(true);
}

function start<T>(key: string, asker: RequestFor, send: (request: SharedRequest) => Promise<{ answer: T; good: boolean }>): UnderWay {
  const cut = new AbortController();
  const tell: UnderWay['tell'] = new Set(asker.what === 'list' && asker.inLine ? [asker.inLine] : []);
  const inLine = (waits: boolean) => { shared.inLine = waits; for (const each of tell) each(waits); };
  const request: SharedRequest = { for: asker.what === 'list' ? { ...asker, inLine } : { ...asker }, stop: cut.signal };
  const run = async () => {
    try {
      const { answer, good } = await send(request);
      const read = serialize(answer);
      // Not when the cache was cleared meanwhile, or everyone stopped.
      if (good && underWay.get(key) === shared) keep(key, read);
      return read;
    } finally {
      if (underWay.get(key) === shared) underWay.delete(key);
    }
  };
  const shared: UnderWay = { request, cut, waiting: 0, inLine: false, tell, answer: Promise.resolve().then(run) };
  shared.answer.catch(() => {}); // each asker hears of it by itself, and there may be none left
  underWay.set(key, shared);
  return shared;
}

/** The shared request's answer for one asker, who may stop waiting; the last to stop stops the request. */
function answerFor(key: string, shared: UnderWay, stop: AbortSignal | undefined): Promise<Buffer> {
  shared.waiting++;
  return new Promise((resolve, reject) => {
    const onStop = () => {
      if (--shared.waiting === 0) {
        // Forgotten at once: who asks now starts a request of its own, not one that is being cut off.
        if (underWay.get(key) === shared) underWay.delete(key);
        shared.cut.abort(stop!.reason);
      }
      reject(stop!.reason);
    };
    stop?.addEventListener('abort', onStop, { once: true });
    shared.answer.then(resolve, reject).finally(() => stop?.removeEventListener('abort', onStop));
  });
}

/**
 * The answer to `question` (everything that makes it another one, the indexer among it): the kept one, that of the same
 * question under way, or what `send` gets. A request that fails rejects for all who share it, and is not kept.
 */
export async function askOnce<T>(
  question: readonly unknown[],
  asker: { for: RequestFor; stop?: AbortSignal },
  send: (request: SharedRequest) => Promise<{ answer: T; good: boolean }>,
): Promise<{ answer: T; from: AnswerFrom }> {
  asker.stop?.throwIfAborted();
  const key = JSON.stringify(question);
  const had = keptAnswer(key);
  if (had) return { answer: deserialize(had) as T, from: 'kept' };
  const other = underWay.get(key);
  if (other) joinedBy(other, asker.for);
  const answer = await answerFor(key, other ?? start(key, asker.for, send), asker.stop);
  return { answer: deserialize(answer) as T, from: other ? 'joined' : 'sent' };
}

/** How many answers are kept, and their size in bytes. */
export function searchCacheHolds(): { answers: number; size: number } {
  return { answers: kept.size, size: keptBytes };
}

/** Forgets every kept answer, and says how many. A request under way still answers who waits for it, and is not kept. */
export function clearKeptSearches(): number {
  const answers = kept.size;
  for (const key of [...kept.keys()]) forget(key);
  underWay.clear();
  return answers;
}
