/**
 * URL helper utilities
 *
 * Shared logic for resolving the request's absolute base URL in a way that
 * survives reverse proxies on non-standard ports.
 */

import type { Request } from 'express';

let savedBaseUrl: () => string | undefined = () => undefined;
/** Where the base URL saved on the Install page is read (config's `baseUrl`; bound by config/index.ts). */
export function bindSavedBaseUrl(read: () => string | undefined): void {
  savedBaseUrl = read;
}

/**
 * The base URL other devices reach Codename: Kaiju at, when one is configured: BASE_URL, else the address saved on the
 * Install page when it couldn't tell the machine's address. No trailing slash.
 */
export function configuredBaseUrl(): string | undefined {
  const v = process.env.BASE_URL || savedBaseUrl() || undefined;
  return v?.replace(/\/+$/, '');
}

/**
 * Resolve the request's absolute base URL, honoring X-Forwarded-Port for
 * reverse proxies on non-standard ports. `trust proxy` must be enabled
 * (set in server.ts) for req.protocol to reflect X-Forwarded-Proto.
 *
 * Uses req.get('host') (raw Host header) rather than req.hostname so behavior
 * stays consistent with existing call sites. Setups where the proxy rewrites
 * Host without preserving the original should set BASE_URL (or save the address on the Install page) instead.
 */
const IPV6_HOST_RE = /^(\[[0-9a-fA-F:.]+\])(?::(\d{1,5}))?$/;
const NAME_HOST_RE = /^([a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?\.?)(?::(\d{1,5}))?$/;

function parseHostHeader(raw: string): { host: string; hasPort: boolean } | null {
  if (!raw || /[\x00-\x20\x7f@/?#\\]/.test(raw)) return null;
  const match = raw.startsWith('[') ? IPV6_HOST_RE.exec(raw) : NAME_HOST_RE.exec(raw);
  if (!match) return null;
  const [, hostname, portStr] = match;
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || portStr.startsWith('0')) return null;
  }
  try {
    const u = new URL(`http://${raw}`);
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash || !u.hostname) return null;
  } catch {
    return null;
  }
  return { host: `${hostname}${portStr ? `:${portStr}` : ''}`, hasPort: portStr !== undefined };
}

export function resolveBaseUrl(req: Request): string {
  const configured = configuredBaseUrl();
  if (configured) return configured;

  const proto = String(req.protocol || '').toLowerCase() === 'https' ? 'https' : 'http';
  const rawHost = (req.get('host') || '').split(',')[0].trim();
  const { host: hostHeader, hasPort: hostHasPort } = parseHostHeader(rawHost) ?? { host: 'localhost', hasPort: false };
  if (hostHasPort) return `${proto}://${hostHeader}`;

  const fwdRaw = (req.get('x-forwarded-port') || '').split(',')[0].trim();
  const fwdPort = Number(fwdRaw);
  const isDefault = (proto === 'https' && fwdPort === 443) || (proto === 'http' && fwdPort === 80);
  if (Number.isInteger(fwdPort) && fwdPort > 0 && fwdPort < 65536 && !isDefault) {
    return `${proto}://${hostHeader}:${fwdPort}`;
  }

  return `${proto}://${hostHeader}`;
}
