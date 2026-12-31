/**
 * Every request to an indexer: straight to it (never through a proxy, even one named in HTTP_PROXY: `proxy: false`), to
 * a web address only (http or https, the first address and every redirect), following at most MAX_REDIRECTS redirects,
 * and reading at most a set size (src/limits.ts). Only the door (src/indexers/door.ts) sends one: an NZB grab and the
 * settings' test search with fetchFromIndexer; the searches and the capabilities by axios with indexerAxiosOptions.
 *
 * Each request says whether its indexer is local (`local`: the owner added it at an address on this computer or the
 * home network, src/indexers/indexerPlace.ts). A request that does not say, or says it is not, is never followed to a
 * local address, at the first address or at a redirect: a host written as an IP address is checked as it is read, and a
 * name by the addresses it has as the connection is made (src/localAddress.ts). A local indexer goes wherever it says.
 */

import type { Readable } from 'node:stream';
import axios from 'axios';
import { BodyTooLargeError, limits } from './limits.js';
import { InternetAddressError, LocalAddressError, localOnly, publicOnly, requirePublicHost } from './localAddress.js';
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
  /** The indexer is one the owner added at a local address: it may be followed to local addresses. */
  local?: boolean;
  /** When `local` is true, require the first hop itself to connect to a local address (used by the test search). */
  firstHopLocal?: boolean;
};

export type IndexerAnswer = {
  ok: boolean;
  status: number;
  statusText: string;
  /** The final URL reached after any redirects. */
  url: string;
  text: () => Promise<string>;
  json: () => Promise<any>;
  headers: Map<string, string>;
  /** The first `bytes` of a body that is not wanted whole, or what came of them in `ms`; then as `discard`. Never throws. */
  start: (bytes: number, ms: number) => Promise<string>;
  /** Lets go of an answer whose body is not wanted: nothing more of it is read, and its connection is closed. */
  discard: () => void;
};

/** The body of an answer as text, read chunk by chunk and cut off at `maxBytes`. `body` is the answer as axios hands it
 *  on, unpacked when it was sent packed; `packed` says whether it was. */
async function readTextUpTo(body: Readable, headers: Map<string, string>, packed: boolean, maxBytes: number | undefined, signal?: AbortSignal): Promise<string> {
  // A declared length counts the bytes as sent, which for a packed answer is fewer than are read: only an answer sent
  // as it is can be refused by its declared length before reading.
  const declared = Number(headers.get('content-length'));
  if (maxBytes !== undefined && !packed && headers.has('content-length') && Number.isFinite(declared) && declared > maxBytes) {
    body.destroy();
    throw new BodyTooLargeError(maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      received += chunk.length;
      if (maxBytes !== undefined && received > maxBytes) throw new BodyTooLargeError(maxBytes);
      chunks.push(chunk);
    }
  } catch (err) {
    body.destroy();
    if (!(err instanceof BodyTooLargeError) && signal?.aborted) throw signal.reason;
    throw err;
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/** The start of a body, up to `bytes` or as much as came in `ms`; then its connection is closed. */
function readStart(body: Readable, bytes: number, ms: number): Promise<string> {
  return new Promise(resolve => {
    const chunks: Uint8Array[] = [];
    let received = 0;
    const end = () => {
      clearTimeout(timer);
      body.destroy();
      resolve(Buffer.concat(chunks).subarray(0, bytes).toString('utf-8'));
    };
    const timer = setTimeout(end, ms);
    body.on('data', (chunk: Uint8Array) => { chunks.push(chunk); if ((received += chunk.length) >= bytes) end(); });
    body.on('end', end).on('close', end).on('error', end);
  });
}

/** A request's failure as the callers know it: the stop's own reason, the refusal of a local address, or
 *  `fetch failed` with what went wrong on the way as its cause. */
function failureOf(err: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return signal.reason;
  const cause = (err as { cause?: unknown })?.cause ?? err;
  if (cause instanceof LocalAddressError || cause instanceof InternetAddressError) return cause;
  return new TypeError('fetch failed', { cause });
}

/**
 * A GET (or `method`) to an indexer, straight to it. A redirect past the MAX_REDIRECTS-th is not followed: its own
 * answer is returned, not ok. A stop (`signal`) rejects with the stop's reason. The body is read when it is asked for
 * (`text`, `json`), up to `maxBytes`, unpacked as axios unpacks it (gzip, deflate with or without its wrapper, brotli;
 * an empty body too); a caller that does not want it says so (`discard`), which closes the connection.
 */
export async function fetchFromIndexer(url: string, options: IndexerFetchOptions = {}): Promise<IndexerAnswer> {
  const { maxBytes, headers, method, signal, local = false, firstHopLocal = false } = options;
  let current = requireWebAddress(url);
  for (let redirects = 0; ; redirects++) {
    const enforceLocalHop = local && firstHopLocal && redirects === 0;
    if (!local) requirePublicHost(current);
    const res = await axios.request<Readable>({
      url: current.href,
      method: method ?? 'GET',
      headers: { Accept: '*/*', 'Accept-Encoding': 'gzip, deflate, br', ...headers },
      signal,
      responseType: 'stream',
      maxRedirects: 0,
      maxContentLength: -1,
      validateStatus: () => true,
      proxy: false,
      ...(local ? (enforceLocalHop ? localOnly : {}) : publicOnly),
    }).catch((err: unknown) => { throw failureOf(err, signal); });
    const headersMap = new Map<string, string>();
    for (const [k, v] of Object.entries(res.headers)) headersMap.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
    const location = headersMap.get('location');
    const ok = res.status >= 200 && res.status < 300;
    if (REDIRECT_STATUSES.has(res.status) && location) {
      res.data.destroy();
      if (redirects >= MAX_REDIRECTS) {
        return { ok, status: res.status, statusText: res.statusText, url: current.href, text: async () => '', json: async () => ({}), headers: headersMap, start: async () => '', discard: () => {} };
      }
      current = requireWebAddress(new URL(location, current).toString());
      console.log(`  ↪️  Redirect ${res.status} → ${current.origin}`);
      continue;
    }
    // axios takes the Content-Encoding out of the headers it hands on once it unpacks; the answer's own lines still say it.
    const sent: string[] = (res.request as { res?: { rawHeaders?: string[] } } | undefined)?.res?.rawHeaders ?? [];
    const packed = sent.some((name, i) => i % 2 === 0 && name.toLowerCase() === 'content-encoding');
    let body: Promise<string> | undefined;
    const read = () => (body ??= readTextUpTo(res.data, headersMap, packed, maxBytes, signal));
    return {
      ok, status: res.status, statusText: res.statusText, url: current.href, headers: headersMap,
      text: read,
      json: async () => JSON.parse(await read()),
      start: (bytes, ms) => (body ??= readStart(res.data, bytes, ms)),
      discard: () => { if (!body) res.data.destroy(); },
    };
  }
}

/**
 * The options every axios request to an indexer carries: straight to it (`proxy: false` keeps HTTP_PROXY out), at
 * most MAX_REDIRECTS redirects, each to a web address, and at most `limits.indexerAnswerBytes` read. Unless the indexer
 * is `local`, no address on the way may be a local one. Throws, in words, when `url` is not a web address, or is a
 * local one that it may not be.
 */
export function indexerAxiosOptions(url: string, local = false) {
  const first = requireWebAddress(url);
  if (!local) requirePublicHost(first);
  return {
    proxy: false as const,
    maxRedirects: MAX_REDIRECTS,
    maxContentLength: limits.indexerAnswerBytes,
    beforeRedirect: (redirect: { protocol?: string; href?: string }) => {
      const to = requireWebAddress(redirect.href ?? `${redirect.protocol}//`);
      if (!local) requirePublicHost(to);
    },
    ...(local ? {} : publicOnly),
  };
}

/** An axios failure in words when one of these limits caused it (an answer past the size limit, a redirect past the
 *  redirect limit, or to an address that is not a web address or is a local one it may not be); undefined for any other. */
export function indexerLimitWords(error: { message?: string; code?: string; cause?: unknown }): string | undefined {
  if (/maxContentLength/.test(error?.message ?? '')) return `the indexer's answer is larger than the ${limits.indexerAnswerBytes}-byte limit`;
  if (error?.code === 'ERR_FR_TOO_MANY_REDIRECTS') return `the indexer sent more than ${MAX_REDIRECTS} redirects`;
  if (error?.code === 'ERR_FR_REDIRECTION_FAILURE') {
    return `the indexer's redirect was not followed: ${(error.cause as Error | undefined)?.message ?? error.message}`;
  }
  if (error?.code === 'ERR_LOCAL_ADDRESS' && error.message) return error.message;
  return undefined;
}
