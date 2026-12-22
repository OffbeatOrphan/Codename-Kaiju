/**
 * Headers for the settings app's own pages (its page, its files, the page that says how to approve an address).
 * Never for what Players are answered: the manifest, the stream list, the play routes and the add-on's logo.
 *
 * The page's scripts, fonts and images come from the app itself (the build puts small fonts and images inline as
 * data: addresses); its styles may be set on elements. Nothing else loads, nothing frames the page, and no
 * address is sent along when a link is followed.
 */
import type { Response } from 'express';

const POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** The headers of a page of the settings app. */
export function pageHeaders(res: Response): void {
  res.setHeader('Content-Security-Policy', POLICY);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
}

/** Static-file headers for `ui/dist`: hashed assets stay cacheable; `.html` and `sw.js` never cache. */
export function setStaticHeaders(res: Response, filePath: string): void {
  if (filePath.endsWith('icon-512.png')) res.setHeader('Access-Control-Allow-Origin', '*'); // the add-on's logo: a Player's page shows it
  else res.setHeader('X-Content-Type-Options', 'nosniff'); // the app's own files are never read as another kind
  if (filePath.endsWith('.html')) pageHeaders(res);
  if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  }
}
