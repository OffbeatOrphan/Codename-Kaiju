/**
 * NZB Content Cache
 *
 * Caches raw NZB XML content downloaded during health checks so that
 * the prepare (`grabNzb`) can reuse it without re-downloading from the indexer.
 * This saves an API grab on indexers that count downloads.
 *
 * An entry leaves memory by itself once it is past its 10 minutes: one timer
 * waits for the oldest, and none is set while nothing is kept. Uses a monotonic
 * clock (`performance.now()`) so wall-clock jumps cannot break expiry order or
 * prematurely drop valid entries.
 */

import { limits } from '../limits.js';

const TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_ENTRIES = 50;

interface CacheEntry {
  content: string;
  bytes: number;
  timestamp: number;
}

const cache = new Map<string, CacheEntry>(); // oldest first: an entry stored again goes to the end
let totalBytes = 0;
let expiryTimer: NodeJS.Timeout | undefined;

const isExpired = (entry: CacheEntry, now: number): boolean => now - entry.timestamp > TTL_MS;

function removeEntry(url: string): void {
  const existing = cache.get(url);
  if (!existing) return;
  totalBytes -= existing.bytes;
  cache.delete(url);
}

/** Set the timer for the oldest entry, unless it is set already. It does not keep node running. */
function watchExpiry(now = performance.now()): void {
  const oldest = cache.values().next().value;
  if (expiryTimer || !oldest) return;
  const wait = Math.max(1, Math.ceil(oldest.timestamp + TTL_MS - now) + 1);
  expiryTimer = setTimeout(dropExpired, wait).unref();
}

function dropExpired(): void {
  expiryTimer = undefined;
  const now = performance.now();
  for (const [url, entry] of cache) if (isExpired(entry, now)) removeEntry(url);
  watchExpiry(now);
}

/** Store raw NZB XML content keyed by URL */
export function cacheNzbContent(url: string, content: string): void {
  const now = performance.now();
  const bytes = Buffer.byteLength(content, 'utf8');
  removeEntry(url);
  if (bytes > limits.nzbCacheBytes) return;
  while (cache.size >= MAX_ENTRIES || (cache.size > 0 && totalBytes + bytes > limits.nzbCacheBytes)) {
    removeEntry(cache.keys().next().value!);
  }
  cache.set(url, { content, bytes, timestamp: now });
  totalBytes += bytes;
  watchExpiry(now);
}

/** Retrieve cached NZB content, or undefined if expired/missing */
export function getCachedNzbContent(url: string): string | undefined {
  const entry = cache.get(url);
  if (!entry) return undefined;
  if (isExpired(entry, performance.now())) {
    removeEntry(url);
    return undefined;
  }
  return entry.content;
}
