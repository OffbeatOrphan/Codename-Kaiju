/**
 * HTTP Proxy Support
 *
 * Routes indexer requests through an HTTP proxy to avoid IP-based blocks.
 * Exit IP is monitored and verified between search and grab to detect
 * proxy reconnects.
 *
 * Per-indexer control: Each indexer can be individually toggled to use or
 * bypass the proxy via config.proxyIndexers.
 *
 * IMPORTANT: Node's native fetch() is undici-based and does NOT support
 * the http.Agent option. We provide proxyFetch() which uses https.request
 * with the proxy agent, and getAxiosProxyConfig() for axios calls.
 */

import { HttpsProxyAgent } from 'https-proxy-agent';
import https from 'https';
import http from 'http';
import { createHash } from 'crypto';
import { config } from './config/index.js';
import { requestContext } from './requestContext.js';
import { configuredBaseUrl } from './utils/urlHelpers.js';
import { BodyTooLargeError, limits } from './limits.js';
import { requireWebAddress } from './webAddress.js';
import { isLoopback } from './setup/installAddress.js';

/**
 * Deterministic short hash of a proxy egress IP. Used as the stable stamp on
 * search results, Regeneration candidates, and URL envelopes. The probe site still
 * logs the raw IP for local debugging; only the boundary between "probed
 * value" and "stored value" is hashed, so a leaked URL or shared link does not
 * directly expose the egress IP.
 *
 * 16 hex chars = 64 bits of entropy
 */
function hashIp(ip: string): string {
  return createHash('sha256').update(ip).digest('hex').slice(0, 16);
}

// Cache resolved exit IPs
const exitIpCache = new Map<string, string>();

// HTTP proxy agent (single shared instance)
let proxyAgent: HttpsProxyAgent<string> | null = null;

const PROXY_DEFAULT_URL = '';

// Sentinel cache key for proxy. All traffic shares one tunnel.
const PROXY_CACHE_KEY = '__proxy__';

// Sentinel returned by probeLiveProxyIp when the probe can't determine an IP.
// Never cached as a baseline (verifyProxyCircuit only writes the cache on a
// confirmed-match probe).
const PROBE_UNKNOWN = 'unknown';

/**
 * Thrown by verifyProxyCircuit when the grab must abort to protect the indexer
 * account (IP changed, baseline unavailable, proxy agent torn down, etc.).
 * Callers that walk a candidate list / batch use `instanceof` to break the
 * loop instead of treating it as a per-item failure and retrying the next
 * item against the same (still-broken) proxy state.
 */
export class ProxyCircuitAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyCircuitAbortError';
  }
}

/**
 * Check whether proxy mode is active.
 */
function isProxyEnabled(): boolean {
  return !!config.proxyMode && config.proxyMode !== 'disabled';
}

/**
 * Check whether proxy is enabled for a specific indexer.
 */
function isProxyEnabledForIndexer(indexerName: string): boolean {
  if (config.proxyMode === 'disabled' || !config.proxyMode) return false;
  const indexerMap = config.proxyIndexers;
  if (!indexerMap) return true; // default: all indexers proxied
  return indexerMap[indexerName] !== false;
}

/**
 * Combined gate: should this caller's traffic flow through the proxy?
 * Folds the global enable check together with the per-indexer opt-out.
 */
function isProxyApplicable(indexerName?: string): boolean {
  if (!isProxyEnabled()) return false;
  if (indexerName !== undefined && !isProxyEnabledForIndexer(indexerName)) return false;
  return true;
}

/**
 * URL-based bypass: true when the URL is reached directly (this machine's
 * loopback addresses or localhost) and not through the proxy tunnel.
 * Mirrors the bypass branches inside proxyFetch so IP verification and
 * IP logging skip URLs the actual fetch would never proxy.
 */
function isDirectUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    return isLoopback(parsed.hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

/**
 * Hide the addon's own deployment hostname in proxy log lines so a shared log
 * doesn't expose the operator's public URL. Indexer hostnames pass through
 * unchanged; only the live request's baseUrl or the configured base URL
 * is redacted.
 */
function redactOwnHost(hostname: string): string {
  try {
    const reqBase = requestContext.getStore()?.baseUrl;
    if (reqBase && new URL(reqBase).hostname === hostname) return '<addon>';
  } catch { /* ignore parse errors */ }
  const configured = configuredBaseUrl();
  if (configured) {
    try {
      if (new URL(configured).hostname === hostname) return '<addon>';
    } catch { /* ignore */ }
  }
  return hostname;
}

/**
 * Get the HTTP proxy agent.
 */
function getProxyAgent(): HttpsProxyAgent<string> {
  const url = config.proxyUrl || PROXY_DEFAULT_URL;
  if (!proxyAgent) {
    proxyAgent = new HttpsProxyAgent(url);
    startKeepalive();
  }
  return proxyAgent;
}

/**
 * Probe the live exit IP through the HTTP proxy (bypasses cache).
 */
function probeLiveProxyIp(agent?: HttpsProxyAgent<string>, stop?: AbortSignal): Promise<string> {
  const httpAgent = agent || getProxyAgent();
  return new Promise<string>((resolve) => {
    let settled = false;
    const finish = (ip: string) => {
      if (settled) return;
      settled = true;
      stop?.removeEventListener('abort', onAbort);
      resolve(ip);
    };
    const req = https.request({
      hostname: 'api.ipify.org',
      path: '/?format=json',
      method: 'GET',
      agent: httpAgent,
      timeout: 10000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          finish(data.ip || PROBE_UNKNOWN);
        } catch { finish(PROBE_UNKNOWN); }
      });
      res.on('error', () => finish(PROBE_UNKNOWN));
    });
    const onAbort = () => { req.destroy(); finish(PROBE_UNKNOWN); };
    req.on('timeout', () => { req.destroy(); finish(PROBE_UNKNOWN); });
    req.on('error', () => finish(PROBE_UNKNOWN));
    if (stop?.aborted) onAbort();
    else stop?.addEventListener('abort', onAbort, { once: true });
    req.end();
  });
}

/**
 * Probe the host's direct (non-proxied) exit IP and cache it for the lifetime
 * of the process. Used to label bypass logs ("direct exit X.X.X.X") so the
 * operator can see which IP an opted-out indexer's traffic actually used.
 * The host's public IP doesn't change during normal operation, so a single
 * cached value is fine; concurrent callers share one in-flight probe.
 */
let directExitIpCache: string | null = null;
let directExitIpInflight: Promise<string> | null = null;
function probeDirectExitIp(): Promise<string> {
  if (directExitIpCache) return Promise.resolve(directExitIpCache);
  if (directExitIpInflight) return directExitIpInflight;
  directExitIpInflight = new Promise<string>((resolve) => {
    const req = https.request({
      hostname: 'api.ipify.org',
      path: '/?format=json',
      method: 'GET',
      timeout: 10000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          resolve(data.ip || PROBE_UNKNOWN);
        } catch { resolve(PROBE_UNKNOWN); }
      });
      res.on('error', () => resolve(PROBE_UNKNOWN));
    });
    req.on('timeout', () => { req.destroy(); resolve(PROBE_UNKNOWN); });
    req.on('error', () => resolve(PROBE_UNKNOWN));
    req.end();
  }).then(ip => {
    if (ip !== PROBE_UNKNOWN) directExitIpCache = ip;
    directExitIpInflight = null;
    return ip;
  });
  return directExitIpInflight;
}

/**
 * Probes the live proxy exit IP directly (no cache read, no cache write).
 * Call immediately AFTER an outbound indexer request so the stamp reflects
 * the proxy's exit IP at the moment that request completed. Bypassing the
 * cache is required because the cached exit IP is refreshed only by
 * verifyProxyCircuit on a confirmed-match grab, so it would be too stale
 * to stamp on results.
 *
 * Returns undefined when the proxy is bypassed (disabled, per-indexer opt-out,
 * direct URL) or when the probe cannot determine an IP.
 */
export async function probeSearchExitIp(targetUrl: string, label: string, indexerName?: string, silent = false): Promise<string | undefined> {
  if (!isProxyApplicable(indexerName)) {
    if (!silent && indexerName !== undefined && isProxyEnabled() && !isProxyEnabledForIndexer(indexerName)) {
      const hostname = new URL(targetUrl).hostname;
      const directIp = await probeDirectExitIp();
      console.log(`🔓 [${label}] proxy bypassed per indexer setting (${indexerName} → ${redactOwnHost(hostname)}, direct exit ${directIp})`);
    }
    return undefined;
  }
  if (isDirectUrl(targetUrl)) return undefined;
  const ip = await probeLiveProxyIp();
  if (!silent) {
    const hostname = new URL(targetUrl).hostname;
    console.log(`🔒 [${label}] ${redactOwnHost(hostname)} via proxy exit ${ip}`);
  }
  // Hash before returning. The raw IP is logged above for local debugging,
  // but the stamp that travels through result objects and URL envelopes is
  // the 16-char hash. See hashIp() for rationale.
  return ip === PROBE_UNKNOWN ? undefined : hashIp(ip);
}

/** The body of a native fetch answer as text, read chunk by chunk and cut off at `maxBytes`. */
async function readTextUpTo(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

type ProxyFetchOptions = {
  headers?: Record<string, string>;
  method?: string;
  signal?: AbortSignal;
  body?: any;
  maxBytes?: number;
};

type ProxyFetchResponse = {
  ok: boolean;
  status: number;
  statusText: string;
  text: () => Promise<string>;
  json: () => Promise<any>;
  headers: Map<string, string>;
};

type HopOutcome =
  | { kind: 'redirect'; status: number; statusText: string; location: string; headers: Map<string, string> }
  | { kind: 'response'; response: ProxyFetchResponse };

async function serializeProxiedBody(options?: ProxyFetchOptions): Promise<{ headers: Record<string, string>; bodyBuffer?: Buffer | string }> {
  const headers: Record<string, string> = { ...(options?.headers || {}) };
  if (options?.body instanceof FormData) {
    const boundary = '----ProxyFetchBoundary' + Date.now().toString(36);
    headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
    const parts: Buffer[] = [];
    for (const [key, value] of options.body.entries()) {
      if (value instanceof Blob) {
        const arrayBuf = await value.arrayBuffer();
        const fileName = (value as File).name || 'file';
        parts.push(Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"; filename="${fileName}"\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`
        ));
        parts.push(Buffer.from(arrayBuf));
        parts.push(Buffer.from('\r\n'));
      } else {
        parts.push(Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
        ));
      }
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const bodyBuffer = Buffer.concat(parts);
    headers['Content-Length'] = bodyBuffer.length.toString();
    return { headers, bodyBuffer };
  }
  return { headers, bodyBuffer: options?.body || undefined };
}

async function sendDirectHop(
  targetUrl: string,
  fetchOptions: Omit<ProxyFetchOptions, 'maxBytes'>,
  maxBytes?: number
): Promise<HopOutcome> {
  const res = await fetch(targetUrl, { ...fetchOptions, redirect: 'manual' });
  const headersMap = new Map<string, string>();
  res.headers.forEach((v, k) => headersMap.set(k, v));
  const location = res.headers.get('location');
  if (REDIRECT_STATUSES.has(res.status) && location) {
    await res.body?.cancel().catch(() => {});
    return { kind: 'redirect', status: res.status, statusText: res.statusText, location, headers: headersMap };
  }
  return {
    kind: 'response',
    response: {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      text: () => maxBytes === undefined ? res.text() : readTextUpTo(res, maxBytes),
      json: async () => JSON.parse(maxBytes === undefined ? await res.text() : await readTextUpTo(res, maxBytes)),
      headers: headersMap,
    },
  };
}

interface ProxiedHopRequest {
  method?: string;
  headers: Record<string, string>;
  bodyBuffer?: Buffer | string;
  signal?: AbortSignal;
  maxBytes?: number;
}

function abortReasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

function sendProxiedHop(targetParsed: URL, hopReq: ProxiedHopRequest): Promise<HopOutcome> {
  const { method, headers, bodyBuffer, signal, maxBytes } = hopReq;
  if (signal?.aborted) {
    return Promise.reject(abortReasonOf(signal));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (value: HopOutcome) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    };

    const targetIsHttps = targetParsed.protocol === 'https:';
    const targetMod = targetIsHttps ? https : http;
    const targetAgent = getProxyAgent();

    const reqOptions: https.RequestOptions = {
      hostname: targetParsed.hostname,
      port: targetParsed.port || (targetIsHttps ? 443 : 80),
      path: targetParsed.pathname + targetParsed.search,
      method: method || 'GET',
      headers,
      agent: targetAgent,
    };

    const req = targetMod.request(reqOptions, (res) => {
      const status = res.statusCode || 0;
      const headersMap = new Map<string, string>();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v) headersMap.set(k, Array.isArray(v) ? v.join(', ') : v);
      }

      if (REDIRECT_STATUSES.has(status) && res.headers.location) {
        // Consume the response body to free the socket
        res.resume();
        finishResolve({
          kind: 'redirect',
          status,
          statusText: res.statusMessage || '',
          location: res.headers.location,
          headers: headersMap,
        });
        return;
      }

      const chunks: Buffer[] = [];
      let received = 0;
      const declared = Number(res.headers['content-length']);
      if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
        req.destroy();
        finishReject(new BodyTooLargeError(maxBytes));
        return;
      }
      res.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (maxBytes !== undefined && received > maxBytes) {
          // Past the limit: stop reading here, drop what was read and end the connection.
          chunks.length = 0;
          req.destroy();
          finishReject(new BodyTooLargeError(maxBytes));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        finishResolve({
          kind: 'response',
          response: {
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage || '',
            text: () => Promise.resolve(body),
            json: () => Promise.resolve(JSON.parse(body)),
            headers: headersMap,
          },
        });
      });
      res.on('error', finishReject);
    });

    req.on('error', finishReject);

    const onAbort = () => {
      finishReject(abortReasonOf(signal!));
      req.destroy();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }

    req.end();
  });
}

/**
 * A fetch()-compatible function that routes through the configured proxy.
 * Node's native fetch (undici) doesn't support http.Agent, so we use
 * http/https.request directly and return a Response-like object.
 *
 * Each hop evaluates direct-address rules independently (loopback addresses
 * go direct; external hosts route through the proxy when applicable).
 */
export async function proxyFetch(
  url: string,
  options?: ProxyFetchOptions,
  indexerName?: string
): Promise<ProxyFetchResponse> {
  // Bypass via the same gates as getAxiosProxyConfig and verifyProxyCircuit
  // so search, verify, and grab decide identically.
  const proxyBypass = !isProxyApplicable(indexerName);
  const { maxBytes, ...fetchOptions } = options ?? {};
  let currentParsed = requireWebAddress(url);
  let currentUrl = url;

  for (let redirectCount = 0; ; redirectCount++) {
    const useDirect = proxyBypass || isDirectUrl(currentUrl);
    let hop: HopOutcome;
    if (useDirect) {
      const hopFetchOptions = redirectCount === 0
        ? fetchOptions
        : { headers: fetchOptions.headers, method: fetchOptions.method, signal: fetchOptions.signal };
      hop = await sendDirectHop(currentUrl, hopFetchOptions, maxBytes);
    } else {
      const { headers, bodyBuffer } = redirectCount === 0
        ? await serializeProxiedBody(options)
        : { headers: { ...(options?.headers || {}) }, bodyBuffer: undefined };
      hop = await sendProxiedHop(currentParsed, {
        method: options?.method,
        headers,
        bodyBuffer,
        signal: options?.signal,
        maxBytes,
      });
    }

    if (hop.kind === 'redirect') {
      if (redirectCount >= MAX_REDIRECTS) {
        return {
          ok: false,
          status: hop.status,
          statusText: hop.statusText,
          text: () => Promise.resolve(''),
          json: () => Promise.resolve({}),
          headers: hop.headers,
        };
      }
      currentParsed = requireWebAddress(new URL(hop.location, currentUrl).toString());
      currentUrl = currentParsed.toString();
      console.log(`  ↪️  Redirect ${hop.status} → ${currentUrl}`);
      continue;
    }

    return hop.response;
  }
}

// Dedup concurrent circuit verification probes, keyed by expected IP.
// Concurrent grabs from the same search (same expected IP) share one probe;
// grabs from different searches (different expected IPs) do not collide.
type VerifyFlight = { promise: Promise<string>; controller: AbortController; waiters: number };
const verifyInflight = new Map<string, VerifyFlight>();

async function waitForVerify(flight: VerifyFlight, stop?: AbortSignal): Promise<string> {
  if (stop?.aborted) throw new Error('Proxy verification stopped');
  flight.waiters++;
  let onAbort: (() => void) | undefined;
  try {
    if (!stop) return await flight.promise;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('Proxy verification stopped'));
      stop.addEventListener('abort', onAbort, { once: true });
      if (stop.aborted) onAbort();
    });
    return await Promise.race([flight.promise, aborted]);
  } finally {
    if (onAbort) stop?.removeEventListener('abort', onAbort);
    flight.waiters--;
    if (flight.waiters === 0) flight.controller.abort();
  }
}

// Fire-and-forget the downstream cache clears shared by every rotation-detection
// path (grab-time IP mismatch, grab-time missing baseline, keepalive rotation).
// A rotation stales every pre-rotation stamp, so the next search re-probes and
// re-stamps. Fire-and-forget so the caller's abort/throw surfaces with no latency.
function fanOutRotationClears(): void {
  void import('./addon/index.js').then(m => m.clearSearchCache?.()).catch(err => console.warn('🔒 ⚠️ clearSearchCache failed:', err?.message));
  void import('./play/regeneration.js').then(m => m.clearRegenerationGroups?.()).catch(err => console.warn('🔒 ⚠️ clearRegenerationGroups failed:', err?.message));
  void import('./play/playEntry.js').then(m => m.cancelAllPlayEntryWalks?.()).catch(err => console.warn('🔒 ⚠️ cancelAllPlayEntryWalks failed:', err?.message));
}

/**
 * Verify the proxy exit IP for a URL still matches what we saw during search.
 * If the IP changed, this throws an error to abort the operation. A mismatched
 * IP between search and grab can get the indexer account banned.
 *
 * `expectedIp` is the IP that was live when the search producing this grab ran.
 * It must be supplied by the caller (read from `result.searchExitIp` for a
 * grab, or from the CandidateState for a Play entry submit). Per-result
 * binding is what protects against a newer search overwriting a global baseline
 * between rotation and grab.
 *
 * Concurrent verifications with the same expected IP share a single probe.
 * Invalidates stale state so the next search+grab cycle starts fresh.
 */
export async function verifyProxyCircuit(targetUrl: string, label: string, indexerName?: string, expectedIp?: string, stop?: AbortSignal): Promise<void> {
  if (stop?.aborted) throw new Error('Proxy verification stopped');
  const proxyBypass = !isProxyApplicable(indexerName);
  const urlDirect = isDirectUrl(targetUrl);

  if (proxyBypass || urlDirect) {
    // If the caller stamped an expectedIp, the search ran through the proxy on
    // that IP. The proxy is no longer applicable here (globally disabled,
    // index-manager swapped, per-indexer flag flipped, or grab URL is direct),
    // so the grab would exit on a different IP than the search. That's the
    // mismatch this function exists to prevent. Abort.
    if (expectedIp) {
      const hostname = new URL(targetUrl).hostname;
      console.error(`🔒 🚫 [${label}] proxy bypass conflicts with stamp ${expectedIp} for ${redactOwnHost(hostname)}, ABORTING to protect account`);
      throw new ProxyCircuitAbortError(`Proxy bypass conflicts with search-time stamp (label: ${label}). Configuration changed between search and grab. Operation aborted to prevent account ban.`);
    }
    if (proxyBypass && indexerName !== undefined && isProxyEnabled() && !isProxyEnabledForIndexer(indexerName)) {
      const hostname = new URL(targetUrl).hostname;
      const directIp = await probeDirectExitIp();
      console.log(`🔓 [${label}] proxy bypassed per indexer setting (${indexerName} → ${redactOwnHost(hostname)}, direct exit ${directIp})`);
    }
    return;
  }

  const hostname = new URL(targetUrl).hostname;
  // expectedIp is always a 16-char hex hash or undefined after hashIp(); the raw
  // PROBE_UNKNOWN string never reaches here (probeSearchExitIp returns undefined
  // for it). Treat any falsy expectedIp as a missing baseline.
  if (!expectedIp) {
    // A missing baseline on a proxy-applicable grab means the search that
    // produced this result couldn't be stamped, which only happens on a
    // mid-search VPN rotation (consensusSearchIp bailed). That rotation also
    // stales every pre-rotation stamp, and the unstamped results are sitting in
    // the search cache. Without the fan-out they replay on every cache hit and
    // stay wedged until TTL; clear downstream so the next search re-stamps fresh.
    console.error(`🔒 🚫 [${label}] VPN IP baseline unavailable for ${redactOwnHost(hostname)}: ABORTING to protect account, invalidating search + Regeneration caches; retry from a fresh search`);
    fanOutRotationClears();
    throw new ProxyCircuitAbortError(`Proxy exit IP baseline unavailable for ${redactOwnHost(hostname)} (label: ${label}). Operation [${label}] aborted to prevent account ban. Please retry from a fresh search.`);
  }

  if (!proxyAgent) {
    // Caller asserted a specific search-time stamp, but the agent was torn
    // down (clearProxyCache or never initialised). The grab cannot be made
    // safely.
    console.error(`🔒 🚫 [${label}] proxy agent missing for ${redactOwnHost(hostname)} after search asserted stamp ${expectedIp}, ABORTING`);
    throw new ProxyCircuitAbortError(`Proxy agent unavailable (label: ${label}). Operation [${label}] aborted to prevent account ban.`);
  }

  // Concurrent verifies with the same expectedIp share one probe (saves a redundant
  // ipify round-trip), but the success log lives OUTSIDE this dedup so every caller
  // emits one log line with its own label. Without that lift, a multi-candidate Play entry
  // run only logs the first caller's verify and the rest pass through silently.
  let flight = verifyInflight.get(expectedIp);
  if (!flight) {
    const controller = new AbortController();
    const promise = (async () => {
      const ip = await probeLiveProxyIp(undefined, controller.signal);
      if (ip === PROBE_UNKNOWN) {
        console.error(`🔒 🚫 [${label}] VPN IP probe returned unknown for ${redactOwnHost(hostname)}, ABORTING to protect account`);
        throw new ProxyCircuitAbortError(`Proxy exit IP probe returned unknown (label: ${label}). Operation [${label}] aborted to prevent account ban. Please retry.`);
      }

      // expectedIp is the 16-char hash that was stamped at search time. Hash
      // the live IP and compare. Raw IPs are still logged for local debugging;
      // they only become hashes at this comparison boundary so leaked URLs do
      // not directly expose the egress IP.
      const liveHash = hashIp(ip);
      if (liveHash !== expectedIp) {
        // VPN IP changed. Every result carrying the old hash (this search, plus any
        // persisted Regeneration groups from before the rotation) would fail the same
        // way, so fan out the downstream clears and let the next search re-stamp on
        // the new IP. fanOutRotationClears is fire-and-forget, so the throw below
        // surfaces to the caller immediately without waiting on the clears.
        console.error(`🔒 🚫 [${label}] VPN IP changed for ${redactOwnHost(hostname)}: live exit IP ${ip} (hash ${liveHash}) does not match stamp ${expectedIp}, ABORTING to protect account`);
        exitIpCache.delete(PROXY_CACHE_KEY);
        fanOutRotationClears();
        throw new ProxyCircuitAbortError(`Proxy exit IP changed (live ${ip} hashes to ${liveHash}, expected stamp ${expectedIp}). Operation [${label}] aborted to prevent account ban. Please retry, the next request will use the new IP.`);
      }

      // verifyProxyCircuit owns this cache's lifecycle: set on confirmed match,
      // delete on rotation (above). The keepalive reads it to detect rotation
      // between ticks; nothing else writes it.
      exitIpCache.set(PROXY_CACHE_KEY, ip);
      return ip;
    })();

    flight = { promise, controller, waiters: 0 };
    verifyInflight.set(expectedIp, flight);
    const ownFlight = flight;
    void promise.then(
      () => { if (verifyInflight.get(expectedIp) === ownFlight) verifyInflight.delete(expectedIp); },
      () => { if (verifyInflight.get(expectedIp) === ownFlight) verifyInflight.delete(expectedIp); },
    );
  }
  const liveIp = await waitForVerify(flight, stop);

  console.log(`🔒 [${label}] VPN IP verified for ${redactOwnHost(hostname)}, exit IP ${liveIp} matches stamp`);
}

/**
 * Get an axios httpAgent/httpsAgent config object for the active proxy.
 * Omits proxy agents when the proxy is disabled, opted out for this indexer,
 * or the target URL is a direct loopback address.
 */
export function getAxiosProxyConfig(targetUrl: string, indexerName?: string): { httpAgent?: HttpsProxyAgent<string>; httpsAgent?: HttpsProxyAgent<string>; maxContentLength: number } {
  // Every indexer answer read through here stops being read at the limit.
  const maxContentLength = limits.indexerAnswerBytes;
  if (!isProxyApplicable(indexerName) || isDirectUrl(targetUrl)) return { maxContentLength };
  const agent = getProxyAgent();
  return { httpAgent: agent, httpsAgent: agent, maxContentLength };
}

// --- Proxy IP keepalive ---
// Periodically probe the tunnel to detect VPN reconnects / server rotation.
// Telemetry only after the per-result IP fix: verifyProxyCircuit compares the
// live probe against each result's stamped searchExitIp, so the cache is not
// the source of truth for grab verification. Clearing the cache here is a
// hygiene step so the next search re-probes and stamps fresh results.
const KEEPALIVE_INTERVAL_MS = 30 * 1000; // 30 seconds
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

function startKeepalive(): void {
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(async () => {
    if (!isProxyEnabled()) return;

    // Probe the proxy tunnel for IP changes
    if (isProxyEnabled() && proxyAgent) {
      try {
        const ip = await probeLiveProxyIp();
        const previousIp = exitIpCache.get(PROXY_CACHE_KEY);
        if (previousIp && previousIp !== ip && ip !== PROBE_UNKNOWN) {
          console.warn(`🔒 ⚠️ VPN IP changed: ${previousIp} → ${ip}, invalidating proxy + search + Regeneration caches; next search will re-probe`);
          exitIpCache.delete(PROXY_CACHE_KEY);
          // Same fan-out as verifyProxyCircuit's rotation branches: clear
          // downstream caches proactively so the next grab finds fresh
          // stamps instead of eating a bogus "VPN IP changed" abort.
          fanOutRotationClears();
          // Leave verifyInflight alone: it's keyed by expected IP, so any
          // in-flight verifications complete against their own stamped IP.
        }
      } catch { /* keepalive failure is non-fatal */ }
    }
  }, KEEPALIVE_INTERVAL_MS);
  keepaliveTimer.unref(); // don't prevent process exit
}

function stopKeepalive(): void {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

/**
 * Clear all cached proxy agents and state.
 */
export function clearProxyCache(): void {
  exitIpCache.clear();
  verifyInflight.clear();
  proxyAgent = null;
  stopKeepalive();
}
