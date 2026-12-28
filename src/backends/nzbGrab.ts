/**
 * NZB grab shared by every Backend: the cached copy or an indexer
 * download (fetchFromIndexer), then validation and grab tracking. The Backend's
 * prepare gets the NZB through grabSourceNzb (sourceNzb.ts); the Play entry's Walk
 * grabs through walkGrab, which sorts failures the same way.
 */

import { userAgent } from '../userAgent.js';
import { fetchFromIndexer } from '../indexerFetch.js';
import { namedIndexerIsLocal } from '../indexers/indexerPlace.js';
import { getCachedNzbContent, cacheNzbContent } from '../health/nzbContentCache.js';
import { trackGrab } from '../statsTracker.js';
import { sourceFailure, isSourceFailure } from './types.js';
import { BodyTooLargeError, limits } from '../limits.js';
import { hideBracedPasswords, withoutPassword } from './nzbPassword.js';
import { parseNewznabErrorTag } from '../parsers/newznabClient.js';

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
 * NZB grab shared by every Backend: cached copy or indexer download,
 * content validation and grab tracking. Returns the
 * NZB text. Throws a Source failure only for bad content (an invalid NZB body,
 * sourceFailure) or a link the indexer says is gone (404 and other 4xx, an
 * error payload with code 300: LinkGoneError). An indexer that is unavailable or refuses us
 * (429, 5xx, 401/403, an error payload with any other code, network error,
 * download timeout) throws a plain error, so the player gets
 * the failure video and the Source stays alive.
 * `stop`: cuts the download off when it aborts (a Walk that ended), with a plain error.
 * Backends don't call it: they go through grabSourceNzb (src/backends/sourceNzb.ts).
 */
export async function grabNzb(
  nzbUrl: string,
  title: string,
  budgetMs?: number,
  logPrefix = '',
  indexerName?: string,
  stop?: AbortSignal,
): Promise<string> {
  hideBracedPasswords({ nzbUrl, title });
  const budgetStart = Date.now();
  const remainingBudget = () => budgetMs ? Math.max(1000, budgetMs - (Date.now() - budgetStart)) : 30000;
  const indexerForLog = (typeof indexerName === 'string' ? indexerName.trim() : '') || '(unknown)';
  // Check if NZB was already downloaded during health checks
  let nzbContent = getCachedNzbContent(nzbUrl);
  let freshlyDownloaded = false;
  let downloadStart = 0;
  let downloadMs: number | undefined; // the indexer's download time, kept with the grab (the fastest indexer)
  if (nzbContent) {
    console.log(`${logPrefix}  \u{1F4BE} Using cached NZB from health check (${nzbContent.length} bytes)`);
  } else {
    // Download NZB from indexer with timeout
    const downloadUserAgent = userAgent();
    console.log(`${logPrefix}  \u{1F4E5} Downloading NZB from indexer: ${withoutPassword(nzbUrl)}`);
    const stopped = () => new Error(`NZB download stopped for ${indexerForLog}`);
    if (stop?.aborted) throw stopped();
    const controller = new AbortController();
    const downloadTimeoutMs = remainingBudget();
    const timeout = setTimeout(() => controller.abort(), downloadTimeoutMs);
    const onStop = () => controller.abort();
    stop?.addEventListener('abort', onStop, { once: true });

    let status: { code: number; text: string } | undefined; // an answer that is no NZB
    let body = '';
    downloadStart = Date.now();
    // The limit covers the whole NZB, its body too: an indexer can stop sending halfway.
    try {
      const nzbResponse = await fetchFromIndexer(nzbUrl, {
        headers: { 'User-Agent': downloadUserAgent },
        signal: controller.signal,
        maxBytes: limits.nzbBytes,
        local: await namedIndexerIsLocal(indexerName),
      });
      if (nzbResponse.ok) body = await nzbResponse.text();
      else {
        status = { code: nzbResponse.status, text: `${nzbResponse.status} ${nzbResponse.statusText}`.trim() };
        nzbResponse.discard(); // its body says nothing we read: let go of the connection
      }
    } catch (err) {
      if (stop?.aborted) throw stopped();
      // An NZB past the limit is not read on: this Source is skipped, the viewer goes on to the next.
      if (err instanceof BodyTooLargeError) throw sourceFailure(`NZB from ${indexerForLog} is larger than the limit (${limits.nzbBytes} bytes), skipped`);
      // The indexer, not the Source, failed: no dead mark.
      if (controller.signal.aborted) {
        throw new Error(`NZB download timed out after ${Math.round(downloadTimeoutMs / 1000)}s for ${indexerForLog}`);
      }
      throw new Error(`NZB download failed for ${indexerForLog}: ${(err as Error).message}`);
    } finally {
      clearTimeout(timeout);
      stop?.removeEventListener('abort', onStop);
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
    downloadMs = Date.now() - downloadStart;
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
      const errorMsg = errorTag.description || 'Unknown indexer error';
      const code = errorTag.code;
      if (code === '300') throw new LinkGoneError(`Indexer says the NZB is gone (code 300): ${errorMsg}`);
      throw new Error(`Indexer ${indexerForLog} refused the grab: ${errorMsg} (code ${code ?? 'none'}; indexer unavailable, Source kept)`);
    }
    throw sourceFailure(`Invalid NZB content received (${nzbContent.length} bytes)`);
  }

  // Single grab-tracking chokepoint. Cache hits skip this; invalid NZBs throw above.
  if (freshlyDownloaded) {
    trackGrab(indexerForLog, title, downloadMs);
  }

  return nzbContent;
}

/**
 * The Walk's grab: grabNzb, keeping the NZB for the check and the prepare. It sorts
 * its answers as grabNzb does: a Source failure (sourceFailure, isBadSource) for a link the indexer says is gone or
 * bad content, a plain error for an indexer that refuses or cannot be reached.
 * `stop` cuts the grab off.
 */
export async function walkGrab(nzbUrl: string, title: string, logPrefix = '', indexerName?: string, stop?: AbortSignal): Promise<void> {
  if (getCachedNzbContent(nzbUrl)) return;
  try {
    cacheNzbContent(nzbUrl, await grabNzb(nzbUrl, title, undefined, logPrefix, indexerName, stop));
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
