/**
 * An indexer's test search: one Newznab search with the key, and what it found said in words. Adding an
 * indexer from the settings app runs it first and saves the indexer only when it passes.
 *
 * A Newznab indexer refuses a wrong key with an `<error code=… description=…/>` reply, usually sent with HTTP 200, so
 * the reply's body is read, not only its status. `local`: the address typed is a local one (src/localAddress.ts), so
 * the search may be followed to local addresses. `indexer`: the name of a saved one, absent for one being added;
 * `notAsSaved`: its key or address is a new one, so the answer says nothing of the saved indexer.
 */

import { BodyTooLargeError, limits } from '../limits.js';
import type { DoorAnswer, DoorFetchOptions } from '../indexers/door.js';
import { cleanIndexerWords } from '../indexers/reply.js';
import { parseNewznabErrorTag } from './newznabError.js';

/** The door's fetchThroughDoor, or a test's stand-in. */
export type FetchLike = (url: string, options: DoorFetchOptions) => Promise<DoorAnswer>;

export interface TestSearch { ok: boolean; message: string; results?: number }

const host = (url: string) => {
  try { return new URL(url).host; } catch { return url; }
};

function testSearchUrl(url: string, apiKey: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set('t', 'search');
    u.searchParams.set('apikey', apiKey);
    u.searchParams.set('q', 'test');
    u.searchParams.set('limit', '10');
    return u.href;
  } catch {
    const join = url.includes('?') ? '&' : '?';
    return `${url}${join}t=search&apikey=${encodeURIComponent(apiKey)}&q=test&limit=10`;
  }
}

export interface TestSearchOptions {
  local?: boolean;
  indexer?: string;
  notAsSaved?: boolean;
}

export async function runTestSearch(fetchFn: FetchLike, url: string, apiKey: string, userAgent: string, opts: TestSearchOptions = {}): Promise<TestSearch> {
  const { local = false, indexer, notAsSaved = false } = opts;
  const searchUrl = testSearchUrl(url, apiKey);
  let status: number, statusText: string, body: string;
  let finalUrl: string | undefined;
  try {
    const r = await fetchFn(searchUrl, {
      headers: { 'User-Agent': userAgent },
      indexer,
      notAsSaved,
      kind: 'test',
      for: { what: 'page' },
      timeoutMs: 15_000,
      maxBytes: limits.indexerAnswerBytes,
      local,
      ...(local ? { firstHopLocal: true } : {}),
    });
    ({ status, statusText, url: finalUrl } = r);
    body = await r.text();
  } catch (e) {
    if (e instanceof BodyTooLargeError) return { ok: false, message: `Test search failed: ${host(url)} sent an answer larger than the app reads. Check the API address.` };
    const err = e as { name?: string; message?: string; cause?: { code?: string } };
    const why = err?.name === 'TimeoutError' ? 'no answer in 15 seconds' : err?.cause?.code ?? err?.message ?? 'no answer';
    return { ok: false, message: `Test search failed: couldn't reach ${host(url)} (${why}). Check the API address.` };
  }
  const error = parseNewznabErrorTag(body);
  if (error?.description !== undefined) {
    const said = cleanIndexerWords(error.description, { url: searchUrl, finalUrl, maxChars: 200 });
    return { ok: false, message: `Test search failed: the indexer answered “${said}”.` };
  }
  if (status < 200 || status >= 300) {
    return { ok: false, message: `Test search failed: the indexer answered ${status}${statusText ? ` ${statusText}` : ''}.` };
  }
  if (!/<rss\b|<channel\b/i.test(body)) {
    return { ok: false, message: `Test search failed: ${host(url)} didn't answer as a Newznab indexer. Check the API address.` };
  }
  const results = (body.match(/<item\b/gi) ?? []).length;
  return { ok: true, message: 'The test search worked.', results };
}
