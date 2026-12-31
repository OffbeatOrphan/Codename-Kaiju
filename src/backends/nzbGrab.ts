/**
 * NZB grab shared by every Backend: the cached copy or an indexer
 * download (through the door, src/indexers/door.ts), then validation and grab tracking. The Backend's
 * prepare gets the NZB through grabSourceNzb (sourceNzb.ts); the Play entry's Walk
 * grabs through walkGrab, which sorts failures the same way.
 */

import { userAgent } from '../userAgent.js';
import { fetchThroughDoor, IndexerNotAskedError, type RequestFor } from '../indexers/door.js';
import { cleanIndexerWords } from '../indexers/reply.js';
import { NoTurnError } from '../indexers/line.js';
import { namedIndexerIsLocal } from '../indexers/indexerPlace.js';
import { reachIndexer } from '../indexers/lineDown.js';
import { getCachedNzbContent, hasCachedNzb, cacheNzbContent } from '../health/nzbContentCache.js';
import { trackGrab } from '../statsTracker.js';
import { sourceFailure, isSourceFailure } from './types.js';
import { BodyTooLargeError, limits } from '../limits.js';
import { hideBracedPasswords, withoutPassword } from './nzbPassword.js';
import { parseNewznabErrorTag } from '../parsers/newznabError.js';

/**
 * The indexer took the link down: a 404 or other 4xx, or an error payload with code 300 (no such item). A Source
 * failure (isSourceFailure) of that indexer's Source alone: the same upload may still be on another indexer. A bad NZB
 * body is not this: it is the upload's own (sourceFailure).
 */
export class LinkGoneError extends Error {
  readonly isBadSource = true;
  readonly isTimeout = false;
  readonly isEpisodeSpecific = false;
  constructor(message: string) { super(message); this.name = 'LinkGoneError'; }
}

/**
 * The indexer was not heard: no connection, no answer in time, or an answer that broke off. A plain error, no Source
 * failure. The line may be down, which the Walk's grab finds out (walkGrab). `timedOut`: the time ran out; `began`: an
 * answer had begun by then, so the indexer is there and stopped sending.
 */
class IndexerSilentError extends Error {
  constructor(message: string, readonly timedOut: boolean, readonly began: boolean) { super(message); this.name = 'IndexerSilentError'; }
}

/** In an object, so that a test can shorten them. */
export const grabTimes = {
  /** The most a whole NZB may take. */
  nzbMs: 30_000,
  /** The same for an NZB asked for again, after an indexer that is there gave no answer in that time. */
  againMs: 10_000,
};

export interface GrabNzbOptions {
  budgetMs?: number;
  logPrefix?: string;
  indexerName?: string;
  stop?: AbortSignal;
  asker?: RequestFor;
  onSent?: () => void;
}

/**
 * NZB grab shared by every Backend: cached copy or indexer download,
 * content validation and grab tracking. Returns the
 * NZB text. Throws a Source failure only for bad content (an invalid NZB body,
 * sourceFailure) or a link the indexer says is gone (404 and other 4xx, an
 * error payload with code 300: LinkGoneError). An indexer that is unavailable or refuses us
 * (429, 5xx, 401/403, an error payload with any other code, network error,
 * download timeout) throws a plain error, so the player gets
 * the failure video and the Source stays alive. One that got no turn in its indexer's line throws that NoTurnError.
 * `stop`: cuts the download off when it aborts (a Walk that ended), with a plain error.
 * `asker`: what it is downloaded for. `onSent`: told as the indexer is asked.
 * Backends don't call it: they go through grabSourceNzb (src/backends/sourceNzb.ts).
 */
export async function grabNzb(
  nzbUrl: string,
  title: string,
  opts: GrabNzbOptions = {},
): Promise<string> {
  const { budgetMs, logPrefix = '', indexerName, stop, asker = { what: 'press' }, onSent } = opts;
  hideBracedPasswords({ nzbUrl, title });
  const budgetStart = Date.now();
  const remainingBudget = () => budgetMs ? Math.max(1000, budgetMs - (Date.now() - budgetStart)) : grabTimes.nzbMs;
  const indexerForLog = (typeof indexerName === 'string' ? indexerName.trim() : '') || '(unknown)';
  // Downloaded before (up to 7 days ago): no download
  let nzbContent = await getCachedNzbContent(nzbUrl);
  let freshlyDownloaded = false;
  let downloadMs: number | undefined; // the indexer's download time, kept with the grab (the fastest indexer)
  let finalUrl: string | undefined;
  if (nzbContent) {
    console.log(`${logPrefix}  \u{1F4BE} Using the kept NZB (${nzbContent.length} bytes)`);
  } else {
    // Download NZB from indexer with timeout
    const downloadUserAgent = userAgent();
    console.log(`${logPrefix}  \u{1F4E5} Downloading NZB from indexer: ${withoutPassword(nzbUrl)}`);
    const stopped = () => new Error(`NZB download stopped for ${indexerForLog}`);
    if (stop?.aborted) throw stopped();
    const downloadTimeoutMs = remainingBudget();

    let status: { code: number; text: string } | undefined; // an answer that is no NZB
    let body = '';
    let began = false;
    let sentAt = 0; // its wait in the indexer's line is no part of the download's time
    // The limit covers the whole NZB, its body too: an indexer can stop sending halfway.
    try {
      const nzbResponse = await fetchThroughDoor(nzbUrl, {
        indexer: indexerName,
        kind: 'grab',
        for: asker,
        stop,
        onSent: () => { sentAt = Date.now(); onSent?.(); },
        timeoutMs: downloadTimeoutMs,
        names: [title],
        headers: { 'User-Agent': downloadUserAgent },
        maxBytes: limits.nzbBytes,
        local: await namedIndexerIsLocal(indexerName),
      });
      began = true;
      finalUrl = nzbResponse.url;
      if (nzbResponse.ok) body = await nzbResponse.text();
      else status = { code: nzbResponse.status, text: `${nzbResponse.status} ${nzbResponse.statusText}`.trim() };
    } catch (err) {
      if (stop?.aborted) throw stopped();
      if (err instanceof NoTurnError || err instanceof IndexerNotAskedError) throw err; // it was not asked: neither its fault nor the line's
      // An NZB past the limit is not read on: this Source is skipped, the viewer goes on to the next.
      if (err instanceof BodyTooLargeError) throw sourceFailure(`NZB from ${indexerForLog} is larger than the limit (${limits.nzbBytes} bytes), skipped`);
      // The indexer, not the Source, failed: no dead mark.
      if ((err as Error).name === 'TimeoutError') {
        throw new IndexerSilentError(`NZB download timed out after ${Math.round(downloadTimeoutMs / 1000)}s for ${indexerForLog}`, true, began);
      }
      const message = `NZB download failed for ${indexerForLog}: ${(err as Error).message}`;
      // `fetch failed`: no connection, or one that broke before the answer. Any other failure before it is a refusal
      // to go there at all (a local address, no web address).
      if (began || (err as Error).message === 'fetch failed') throw new IndexerSilentError(message, false, began);
      throw new Error(message);
    }
    if (status) {
      const message = `Failed to download NZB from ${indexerForLog}: ${status.text}`;
      // Rate limit, server error or refused credentials: the indexer is unavailable to us,
      // the Source is not bad. Any other 4xx (404, 410) means the link is gone.
      if (status.code === 429 || status.code >= 500) throw new Error(`${message} (indexer unavailable, Source kept)`);
      if (status.code === 401 || status.code === 403) throw new Error(`${message} (indexer refused us, check its API key; Source kept)`);
      throw new LinkGoneError(message);
    }
    nzbContent = body;
    downloadMs = Date.now() - sentAt;
    console.log(`${logPrefix}  \u2705 NZB downloaded (${nzbContent.length} bytes)`);
    freshlyDownloaded = true;
  }

  // Validate NZB content - must contain <nzb element
  if (!nzbContent.includes('<nzb') || !nzbContent.includes('</nzb>')) {
    // An error payload (200 with a Newznab <error>) is sorted by its code, as an HTTP answer is by its status:
    // 300 (no such item) means the link is gone; every other code (1xx credentials, suspended or
    // privileges, 5xx request or download limit, ...) is the indexer refusing us, the Source kept.
    const errorTag = parseNewznabErrorTag(nzbContent);
    if (errorTag) {
      const errorMsg = cleanIndexerWords(errorTag.description ?? '', { url: nzbUrl, finalUrl, names: [title], maxChars: 200 }) || 'Unknown indexer error';
      const code = errorTag.code;
      if (code === '300') throw new LinkGoneError(`Indexer says the NZB is gone (code 300): ${errorMsg}`);
      throw new Error(`Indexer ${indexerForLog} refused the grab: ${errorMsg} (code ${code ?? 'none'}; indexer unavailable, Source kept)`);
    }
    throw sourceFailure(`Invalid NZB content received (${nzbContent.length} bytes)`);
  }

  // Single grab-tracking chokepoint. Cache hits skip this; invalid NZBs throw above.
  if (freshlyDownloaded) {
    cacheNzbContent(nzbUrl, nzbContent);
    trackGrab(indexerForLog, title, downloadMs);
  }

  return nzbContent;
}

/**
 * The Walk's grab: grabNzb, which keeps the NZB for the check and the prepare. It sorts
 * its answers as grabNzb does: a Source failure (sourceFailure, isBadSource) for a link the indexer says is gone or
 * bad content, a plain error for an indexer that refuses or cannot be reached.
 * A grab the indexer gave no answer to is made once more when that was the line's fault (lineDown.ts): no switched-on
 * indexer could be reached and the line came back, or this one is there now. Else the failure is the indexer's own, or
 * a LineDownError: the line stayed away.
 * `stop` cuts the grab off, unless another waits for the same NZB (`underWay`): the error then says whether the
 * indexer was asked for it (`neverAsked`). A press that joins an Ambush's grab moves it up in the indexer's line.
 */
export async function walkGrab(
  nzbUrl: string,
  title: string,
  opts: Omit<GrabNzbOptions, 'budgetMs' | 'onSent'> = {},
): Promise<void> {
  const { logPrefix = '', indexerName, stop, asker = { what: 'press' } } = opts;
  if (hasCachedNzb(nzbUrl)) return;
  const stopped = (sent: boolean) => Object.assign(new Error(`NZB download stopped for ${indexerName || '(unknown)'}`), { unsent: !sent });
  if (stop?.aborted) throw stopped(false);
  let shared = underWay.get(nzbUrl);
  if (!shared) {
    const cut = new AbortController(), pressed = new AbortController();
    const its = asker.what === 'ambush' ? { ...asker, pressed: pressed.signal } : asker;
    const mine: SharedGrab = {
      cut, pressed, waiting: 0, sent: false,
      done: grabOnce(nzbUrl, title, { logPrefix, indexerName, stop: cut.signal, asker: its, onSent: () => { mine.sent = true; } }).finally(() => letGo(nzbUrl, mine)),
    };
    underWay.set(nzbUrl, shared = mine);
  }
  const grab = shared;
  grab.waiting++;
  const press = () => grab.pressed.abort();
  const later = asker.what === 'ambush' ? asker.pressed : undefined; // one signal for all the Ambush's grabs
  if (asker.what === 'press' || later?.aborted) press();
  else later?.addEventListener('abort', press, { once: true });
  const unhook = () => later?.removeEventListener('abort', press);
  if (!stop) return grab.done.finally(unhook);
  await new Promise<void>((resolve, reject) => {
    const onStop = () => {
      unhook();
      if (--grab.waiting === 0) { letGo(nzbUrl, grab); grab.cut.abort(); }
      reject(stopped(grab.sent));
    };
    stop.addEventListener('abort', onStop, { once: true });
    grab.done.then(resolve, reject).finally(() => { unhook(); stop.removeEventListener('abort', onStop); });
  });
}

/** A stopped grab's indexer was never asked for the NZB (walkGrab): it still waited in its line. */
export const neverAsked = (err: unknown): boolean => err instanceof NoTurnError || err instanceof IndexerNotAskedError || (err as { unsent?: boolean } | null)?.unsent === true;

/** The grabs under way, by link: a clicked entry and the title's hunt that want one NZB at the same moment share its
 *  download. It is cut off only when every one that waited for it was stopped. `pressed`: a press waits for it too. */
interface SharedGrab { cut: AbortController; pressed: AbortController; waiting: number; sent: boolean; done: Promise<void> }
const underWay = new Map<string, SharedGrab>();
/** Whether walkGrab would download nothing: the NZB is here, or another's download of it is under way. */
export const nzbNeedsNoDownload = (nzbUrl: string): boolean => underWay.has(nzbUrl) || hasCachedNzb(nzbUrl);
const letGo = (nzbUrl: string, grab: SharedGrab): void => { if (underWay.get(nzbUrl) === grab) underWay.delete(nzbUrl); };

async function grabOnce(nzbUrl: string, title: string, opts: Omit<GrabNzbOptions, 'budgetMs'> & { stop: AbortSignal }): Promise<void> {
  const grab = (budgetMs?: number) => grabNzb(nzbUrl, title, { ...opts, budgetMs });
  try {
    await grab().catch(async (err: unknown) => {
      if (!(err instanceof IndexerSilentError) || opts.stop.aborted) throw err;
      const now = await reachIndexer(opts.indexerName, err.message, opts.stop);
      if (now === 'not' || (now === 'there' && err.timedOut && err.began)) throw err;
      return grab(now === 'there' && err.timedOut ? grabTimes.againMs : undefined);
    });
  } catch (err) {
    if (isSourceFailure(err)) (err as { badGrab?: boolean }).badGrab = true;
    throw err;
  }
}

/**
 * A Source failure from the Walk's grab: the indexer says the link is gone, or its NZB is bad. Its dead mark is the
 * Source's for every episode.
 */
export function isBadGrab(err: unknown): boolean {
  return isSourceFailure(err) && (err as { badGrab?: boolean }).badGrab === true;
}

/**
 * Which episodes a dead mark is for, one rule for every hunt and a clicked entry: a bad grab, or a check
 * that blocked more than the wanted episode, is the Source's for every episode. Any other failure is the played one's.
 */
export function isBadForEveryEpisode(err: unknown): boolean {
  return isBadGrab(err) || (isSourceFailure(err) && (err as { everyEpisode?: boolean }).everyEpisode === true);
}
