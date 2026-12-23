// The one drop list of deleted settings, kept apart from migrations.ts so it
// can be tested without loading a config from disk. Startup drops them from an old
// config; a save drops them from what a page loaded before the deletion still sends.

// Settings deleted before 0.2.0, the first release, are not listed: 0.2.0 dropped them already, and nothing reads them.

/** Settings deleted from each section, and why. */
const DELETED: Record<string, string[]> = {
  // The per-indexer opt-out of the Play entry's walk: no page set it since the old settings app (0.7.0).
  play: ['healthCheckIndexers'],
  // The cap on the health checks' Usenet connections: fixed (DEFAULT_HEALTH_CHECK_CONNECTION_CAP), no page set it (0.7.0).
  healthChecks: ['maxTotalConnections'],
};

/** Settings deleted from every indexer entry, and why. */
const DELETED_PER_INDEXER: Record<'indexers', string[]> = {
  // Per-indexer search timeouts: fixed at DEFAULT_INDEXER_TIMEOUT_SECONDS (15s), or SEARCH_TIMEOUT; no page set them (0.7.0).
  indexers: ['timeoutEnabled', 'timeout'],
};

/**
 * The indexer proxy's settings, removed with it: every request to an indexer goes straight to it (src/indexerFetch.ts).
 * Its older names go too: Tor's switch and Gluetun's address.
 */
const INDEXER_PROXY = ['proxyMode', 'proxyUrl', 'proxyIndexers', 'useTor', 'gluetunUrl'];

/** The indexer proxy's env vars: set, they are ignored (startup says so, without their values). */
export const INDEXER_PROXY_ENV = ['PROXY_MODE', 'PROXY_URL'];

const filled = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/**
 * Drop the indexer proxy's settings from a config, its address and login with them. `dropped`: anything was; `wasOn`:
 * the proxy was on (an http or Gluetun mode, or an address saved), so the user is told once that indexer connections
 * now go direct.
 */
export function dropIndexerProxy(c: Record<string, unknown>): { dropped: boolean; wasOn: boolean } {
  const wasOn = c.proxyMode === 'http' || c.proxyMode === 'gluetun' || filled(c.proxyUrl) || filled(c.gluetunUrl);
  const present = INDEXER_PROXY.filter(k => k in c);
  for (const k of present) delete c[k];
  return { dropped: present.length > 0, wasOn };
}

/** Top-level settings deleted: the legacy text-search switch the search methods came from (0.2.0's save still took it). */
const DELETED_TOP = ['useTextSearch'];

/** Drop every deleted setting from a config (or from the sections a save sends). True when anything changed. */
export function dropDeletedSettings(c: Record<string, unknown>): boolean {
  let changed = false;
  for (const [section, keys] of Object.entries(DELETED)) {
    const s = c[section] as Record<string, unknown> | undefined;
    if (!s || typeof s !== 'object') continue;
    for (const k of keys) if (k in s) { delete s[k]; changed = true; }
  }
  for (const [list, keys] of Object.entries(DELETED_PER_INDEXER)) {
    const entries = c[list];
    if (!Array.isArray(entries)) continue;
    for (const e of entries as Record<string, unknown>[]) {
      if (!e || typeof e !== 'object') continue;
      for (const k of keys) if (k in e) { delete e[k]; changed = true; }
    }
  }
  for (const k of DELETED_TOP) if (k in c) { delete c[k]; changed = true; }
  return changed;
}

/** The numbers of the `distributor` section that only AltMount's side used: the two connection shares and the quiet zone around its retries. */
const ALTMOUNT_NUMBERS = ['kaiju_share_pct', 'altmount_share_pct', 'quiet_zone_ms'];

/**
 * Drop what only AltMount needed from the `distributor` section: its login and the numbers above. True when anything
 * changed.
 */
export function dropAltmountSettings(c: Record<string, unknown>): boolean {
  const distributor = c.distributor as Record<string, unknown> | null | undefined;
  if (!distributor || typeof distributor !== 'object') return false;
  let changed = false;
  if ('altmountLogin' in distributor) { delete distributor.altmountLogin; changed = true; }
  const numbers = distributor.settings as Record<string, unknown> | null | undefined;
  if (numbers && typeof numbers === 'object') {
    for (const k of ALTMOUNT_NUMBERS) if (k in numbers) { delete numbers[k]; changed = true; }
  }
  return changed;
}
