/**
 * Address Codename: Kaiju uses for its own links, when a request gives none (the stream list's fallback base URL, addon/streamBuilder.ts).
 *
 * Codename: Kaiju change: use 127.0.0.1 instead of localhost. Inside Docker,
 * "localhost" can resolve to IPv6 ::1 first; if the server is not reachable
 * on ::1 the self-request fails.
 * 127.0.0.1 is always IPv4 loopback.
 */
export function getSelfUrl(port: string | number = process.env.PORT || 1337): string {
  return `http://127.0.0.1:${port}`;
}
