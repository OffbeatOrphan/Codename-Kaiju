/**
 * Caps marked as read: caps read since then carry `version` (CAPS_VERSION), and an empty list
 * in them is a kind the indexer said is not available (`available="no"`): it is asked by no ID for that kind. Caps with
 * no version may hold empty lists for caps that could not be read (a Newznab <error> sent with HTTP 200, no
 * <searching> block, no supportedParams), so an empty list there means unknown: the indexer is asked by
 * IMDb. `asRead` reads either; `migrateLegacyCaps` rewrites a config's caps with no version once, at startup.
 */
import type { IndexerCaps } from '../types.js';

export const CAPS_VERSION = 2;

/** The caps as this version reads them: legacy caps (no version) lose their empty lists, which meant unknown. */
export function asRead(caps: IndexerCaps | undefined): IndexerCaps | undefined {
  if (!caps || caps.version !== undefined) return caps;
  const out: IndexerCaps = { version: CAPS_VERSION };
  if (caps.movieSearchParams?.length) out.movieSearchParams = caps.movieSearchParams;
  if (caps.tvSearchParams?.length) out.tvSearchParams = caps.tvSearchParams;
  return out;
}

/** Every Newznab indexer's `caps` in a config read as this version reads them
 *  (asRead). Whether anything changed. */
export function migrateLegacyCaps(c: Record<string, unknown>): boolean {
  let changed = false;
  if (Array.isArray(c.indexers)) {
    for (const row of c.indexers as Record<string, unknown>[]) {
      const caps = row?.caps as IndexerCaps | undefined;
      if (caps && typeof caps === 'object' && caps.version === undefined) {
        row.caps = asRead(caps);
        changed = true;
      }
    }
  }
  return changed;
}
