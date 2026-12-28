/**
 * An indexer's test search: one Newznab search with the key, and what it found said in words. Adding an
 * indexer from the settings app runs it first and saves the indexer only when it passes.
 *
 * A Newznab indexer refuses a wrong key with an `<error code=… description=…/>` reply, usually sent with HTTP 200, so
 * the reply's body is read, not only its status. `local`: the address typed is a local one (src/localAddress.ts), so
 * the search may be followed to local addresses.
 */

import { BodyTooLargeError, limits } from '../limits.js';
import { parseNewznabErrorTag } from './newznabClient.js';

export type FetchLike = (url: string, options?: { headers?: Record<string, string>; signal?: AbortSignal; maxBytes?: number; local?: boolean; firstHopLocal?: boolean })
  => Promise<{ ok: boolean; status: number; statusText: string; text: () => Promise<string> }>;

export interface TestSearch { ok: boolean; message: string; results?: number }

const host = (url: string) => {
  try { return new URL(url).host; } catch { return url; }
};

const unescapeXml = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export async function runTestSearch(fetchFn: FetchLike, url: string, apiKey: string, userAgent: string, local = false): Promise<TestSearch> {
  const searchUrl = `${url}?t=search&apikey=${encodeURIComponent(apiKey)}&q=test&limit=10`;
  let status: number, statusText: string, body: string;
  try {
    const r = await fetchFn(searchUrl, {
      headers: { 'User-Agent': userAgent },
      signal: AbortSignal.timeout(15_000),
      maxBytes: limits.indexerAnswerBytes,
      local,
      ...(local ? { firstHopLocal: true } : {}),
    });
    ({ status, statusText } = r);
    body = await r.text();
  } catch (e) {
    if (e instanceof BodyTooLargeError) return { ok: false, message: `Test search failed: ${host(url)} sent an answer larger than the app reads. Check the API address.` };
    const err = e as { name?: string; message?: string; cause?: { code?: string } };
    const why = err?.name === 'TimeoutError' ? 'no answer in 15 seconds' : err?.cause?.code ?? err?.message ?? 'no answer';
    return { ok: false, message: `Test search failed: couldn't reach ${host(url)} (${why}). Check the API address.` };
  }
  const error = parseNewznabErrorTag(body);
  if (error?.description !== undefined) return { ok: false, message: `Test search failed: the indexer answered “${unescapeXml(error.description)}”.` };
  if (status < 200 || status >= 300) {
    return { ok: false, message: `Test search failed: the indexer answered ${status}${statusText ? ` ${statusText}` : ''}.` };
  }
  if (!/<rss\b|<channel\b/i.test(body)) {
    return { ok: false, message: `Test search failed: ${host(url)} didn't answer as a Newznab indexer. Check the API address.` };
  }
  const results = (body.match(/<item\b/gi) ?? []).length;
  return { ok: true, message: 'The test search worked.', results };
}
