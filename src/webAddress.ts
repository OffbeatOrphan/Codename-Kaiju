/**
 * The one check that an address is a web address (http or https). Asked where an address is typed (AltMount's, an
 * indexer's as it is added or edited, the install address), by every request to AltMount's setup API, and by every
 * request to an indexer (src/indexerFetch.ts) for the address it is given and each redirect it follows.
 */

/** The address as a URL when it is a web address (http or https), else null. */
export function webAddressOf(address: unknown): URL | null {
  if (typeof address !== 'string') return null;
  try {
    const u = new URL(address);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

/** The address as a URL; throws, in words, when it is not a web address. */
export function requireWebAddress(address: string): URL {
  const u = webAddressOf(address);
  if (!u) throw new Error('The address must be a web address starting with http or https');
  return u;
}
