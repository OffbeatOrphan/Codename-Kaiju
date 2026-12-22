/**
 * Every request to an indexer: straight to it (never through a proxy, even one named in HTTP_PROXY; see
 * src/utils/noEnvProxy.ts for the one case Node's fetch reads it), to a web address
 * only (http or https, the first address and every redirect), following at most MAX_REDIRECTS redirects, and reading
 * at most a set size (src/limits.ts). An NZB grab, a health check's NZB and the settings' test search use
 * fetchFromIndexer; the searches and the capabilities use axios with indexerAxiosOptions.
 */

import { BodyTooLargeError, limits } from './limits.js';
import { requireWebAddress } from './webAddress.js';

/** Redirects followed; the next one is not. */
export const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type IndexerFetchOptions = {
  headers?: Record<string, string>;
  method?: string;
  signal?: AbortSignal;
  /** Bytes read at most (after unpacking a compressed answer); past it the read throws BodyTooLargeError. */
  maxBytes?: number;
};

export type IndexerAnswer = {
  ok: boolean;
  status: number;
  statusText: string;
  text: () => Promise<string>;
  json: () => Promise<any>;
  headers: Map<string, string>;
};

/** The body of a fetch answer as text, read chunk by chunk and cut off at `maxBytes`. */
async function readTextUpTo(res: Response, maxBytes: number): Promise<string> {
  // A declared length counts the bytes as sent, which for a compressed answer is fewer than are read: only an
  // uncompressed answer is refused by its declared length before reading.
  const declared = Number(res.headers.get('content-length'));
  if (!res.headers.get('content-encoding') && Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new BodyTooLargeError(maxBytes);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * A GET (or `method`) to an indexer, straight to it. A redirect past the MAX_REDIRECTS-th is not followed: its own
 * answer is returned, not ok. A stop (`signal`) rejects with the stop's reason.
 */
export async function fetchFromIndexer(url: string, options: IndexerFetchOptions = {}): Promise<IndexerAnswer> {
  const { maxBytes, headers, method, signal } = options;
  let current = requireWebAddress(url);
  for (let redirects = 0; ; redirects++) {
    const res = await fetch(current, { headers, method, signal, redirect: 'manual' });
    const headersMap = new Map<string, string>();
    res.headers.forEach((v, k) => headersMap.set(k, v));
    const location = res.headers.get('location');
    const read = () => (maxBytes === undefined ? res.text() : readTextUpTo(res, maxBytes));
    const answer: IndexerAnswer = {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      text: read,
      json: async () => JSON.parse(await read()),
      headers: headersMap,
    };
    if (!REDIRECT_STATUSES.has(res.status) || !location) return answer;
    await res.body?.cancel().catch(() => {});
    if (redirects >= MAX_REDIRECTS) return { ...answer, text: async () => '', json: async () => ({}) };
    current = requireWebAddress(new URL(location, current).toString());
    console.log(`  ↪️  Redirect ${res.status} → ${current}`);
  }
}

/**
 * The options every axios request to an indexer carries: straight to it (`proxy: false` keeps HTTP_PROXY out), at
 * most MAX_REDIRECTS redirects, each to a web address, and at most `limits.indexerAnswerBytes` read. Throws, in
 * words, when `url` is not a web address.
 */
export function indexerAxiosOptions(url: string) {
  requireWebAddress(url);
  return {
    proxy: false as const,
    maxRedirects: MAX_REDIRECTS,
    maxContentLength: limits.indexerAnswerBytes,
    beforeRedirect: (redirect: { protocol?: string; href?: string }) => {
      if (redirect.protocol !== 'http:' && redirect.protocol !== 'https:') requireWebAddress(redirect.href ?? `${redirect.protocol}//`);
    },
  };
}

/** An axios failure in words when one of these limits caused it (an answer past the size limit, a redirect past the
 *  redirect limit or to an address that is not a web address); undefined for any other. */
export function indexerLimitWords(error: { message?: string; code?: string; cause?: unknown }): string | undefined {
  if (/maxContentLength/.test(error?.message ?? '')) return `the indexer's answer is larger than the ${limits.indexerAnswerBytes}-byte limit`;
  if (error?.code === 'ERR_FR_TOO_MANY_REDIRECTS') return `the indexer sent more than ${MAX_REDIRECTS} redirects`;
  if (error?.code === 'ERR_FR_REDIRECTION_FAILURE') {
    return `the indexer's redirect was not followed: ${(error.cause as Error | undefined)?.message ?? error.message}`;
  }
  return undefined;
}
