/**
 * One page of a search, asked of a saved indexer: the one way every search and every further page of it goes out. The
 * search cache stands before the door here, so the same page is asked once in 30 minutes (searchCache.ts).
 */
import { NewznabErrorReply, parseNewznabXmlWithMeta, type NewznabParsedResponse } from '../parsers/newznabClient.js';
import type { UsenetIndexer } from '../types.js';
import { userAgent } from '../userAgent.js';
import { timeIndexerPage } from '../utils/stepTiming.js';
import { askThroughDoor, type RequestFor } from './door.js';
import { indexerIsLocal } from './indexerPlace.js';
import { askOnce, type AnswerFrom } from './searchCache.js';

export interface SearchPageOptions {
  for: RequestFor;
  timeoutMs: number;
  /** 1 for the first, as the log's `indexer_page` step counts them; `params.offset` is what the indexer is asked. */
  page: number;
  stop?: AbortSignal;
}

async function readReply(xml: string, asked: { url: string; finalUrl?: string; params: Record<string, string | number> }): Promise<NewznabParsedResponse> {
  try {
    return await parseNewznabXmlWithMeta(xml, asked);
  } catch (err) {
    throw err instanceof NewznabErrorReply ? err : new Error('the indexer\'s answer was not a Newznab reply', { cause: err });
  }
}

/**
 * The page the indexer answered to these Newznab `params` (its key among them), and where the answer came from. Rejects
 * as askThroughDoor, with a NewznabErrorReply for an error sent as an answer, and for one that cannot be read.
 */
export async function askSearchPage(indexer: UsenetIndexer, params: Record<string, string | number>, opts: SearchPageOptions): Promise<{ reply: NewznabParsedResponse; from: AnswerFrom }> {
  const asked = Object.entries(params).map(([field, value]) => [field, String(value)]).sort(([a], [b]) => (a < b ? -1 : 1));
  const { answer, from } = await askOnce([indexer.name, indexer.url, asked], opts, async shared => {
    const local = await indexerIsLocal(indexer);
    const { body, finalUrl } = await timeIndexerPage(indexer.name, opts.page, () => askThroughDoor(indexer.url, {
      indexer: indexer.name, kind: 'search', for: shared.for, stop: shared.stop, timeoutMs: opts.timeoutMs,
      params, local, headers: { 'User-Agent': userAgent() },
    }));
    const reply = await readReply(body, { url: indexer.url, finalUrl, params });
    return { answer: reply, good: reply.isList };
  });
  return { reply: answer, from };
}
