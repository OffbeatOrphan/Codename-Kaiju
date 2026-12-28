/**
 * Who may use the settings: Codename: Kaiju's own page, opened at an address Codename: Kaiju knows. Every /api route, sign-in
 * and setup too, stands behind `settingsOnly` (src/server.ts). The add-on and its Streams (the install-key routes) do not:
 * a Player is answered at any address and from any website.
 *
 * Known by themselves, so an owner approves nothing at home:
 * - every IP address, and localhost;
 * - the computer's own names: a name without a dot ("laptop"), and one under an ending that only a home network gives out
 *   ("laptop.local", "laptop.lan"). In a container Codename: Kaiju can't read the computer's name, and no website can have
 *   such a name, so the form is enough;
 * - BASE_URL, the address saved on the Install page, and the one the Installer's helper found.
 * Any other address (a custom one, behind a reverse proxy) is approved once on the Account page (config's
 * `approvedAddresses`). Opened at an address it doesn't know, the settings answer with a page that says how.
 *
 * A browser says which page a request comes from in `Origin`, and on https and localhost in `Sec-Fetch-Site` too, and no
 * page can write either itself. A request with neither (a page's own GET, a program) is judged by its address alone.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isLoopback } from './installAddress.js';
import { OLD_UI_PATH, UI_PAGE_PATH } from '../uiPages.js';

/** Endings that no website can have: only a home network's own names end so. */
const HOME_ENDINGS = ['local', 'lan', 'home', 'home.arpa', 'internal', 'localdomain'];

/** The host and port of an address as typed or sent ("laptop:1337", "https://kaiju.example.org/x"), as a browser writes
 *  them: lower case, the protocol's own port left out. Null when it is no address. */
function hostOf(address: string, protocol = 'http:'): { name: string; host: string } | null {
  const raw = address.trim();
  if (!raw || raw.length > 300) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${protocol}//${raw}`);
    const name = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return name ? { name, host: u.host } : null;
  } catch {
    return null;
  }
}

/** Whether `name` is this computer's own by its form alone: an IP address, localhost or a home network's name. */
function ownName(name: string): boolean {
  return net.isIP(name) !== 0 || isLoopback(name) || !name.includes('.') || HOME_ENDINGS.some(e => name.endsWith(`.${e}`));
}

/** The addresses the browser may have used, first the one to name to the viewer: what a reverse proxy says it was asked
 *  for, then the request's own. */
function addressesOf(req: Request): string[] {
  const forwarded = (req.get('x-forwarded-host') ?? '').split(',').map(h => h.trim()).filter(Boolean);
  return [...forwarded, req.get('host') ?? ''];
}

/** The request's own address that Codename: Kaiju doesn't know, else null. Another port of a known one is known. */
function unknownAddress(req: Request, known: string[]): string | null {
  const names = new Set(known.flatMap(k => hostOf(k)?.name ?? []));
  return addressesOf(req).find(a => {
    const h = hostOf(a);
    return !h || !(ownName(h.name) || names.has(h.name));
  }) ?? null;
}

/** Whether another page than Codename: Kaiju's own sent the request. Its own is at the request's address, port included, or
 *  at a known one (a proxy can hand on an address that isn't the browser's). */
function fromAnotherPage(req: Request, known: string[]): boolean {
  const site = req.get('sec-fetch-site');
  if (site === 'same-origin') return false;
  if (site && site !== 'none') return true;
  const origin = req.get('origin');
  if (origin === undefined) return false;
  const from = /^https?:\/\//i.test(origin) ? hostOf(origin) : null;
  if (!from) return true;
  const protocol = new URL(origin).protocol;
  const port = (req.get('x-forwarded-port') ?? '').split(',')[0].trim();
  const own = addressesOf(req).flatMap(a => {
    const h = hostOf(a, protocol);
    if (!h) return [];
    const proxied = /^\d{1,5}$/.test(port) && hostOf(`${h.host.replace(/:\d+$/, '')}:${port}`, protocol);
    return proxied ? [h.host, proxied.host] : [h.host];
  });
  return ![...own, ...known.flatMap(k => hostOf(k, protocol)?.host ?? [])].includes(from.host);
}

interface AddressDeps {
  /** The addresses known by a setting: BASE_URL, the saved address, the helper's and the approved ones. */
  known: () => string[];
  /** The computer's address from the Installer's helper, when there is one, such as "http://192.168.1.20:1337". */
  helperAddress: () => string | undefined;
  port: number | string;
}

/** The Account page's address at home, which is always open. */
const accountAt = (deps: AddressDeps) => `${deps.helperAddress() ?? `http://localhost:${deps.port}`}/account`;
/** What to do to approve `address`, for a message. */
const howTo = (address: string, deps: AddressDeps) =>
  `${deps.helperAddress() ? 'open' : 'on the computer it runs on, open'} ${accountAt(deps)} and approve ${address} under Web addresses.`;
const shown = (address: string) => (hostOf(address) ? address.slice(0, 300) : 'this address');

/** In front of every /api route: only Codename: Kaiju's own page, at a known address; a change is sent as JSON. */
export function settingsOnly(deps: AddressDeps): RequestHandler {
  const refuse = (res: Response, status: number, message: string) => { res.status(status).json({ ok: false, error: message, message }); };
  return (req: Request, res: Response, next: NextFunction) => {
    const known = deps.known();
    const unknown = unknownAddress(req, known);
    if (unknown !== null) {
      return refuse(res, 403, `Codename: Kaiju doesn't know the address ${shown(unknown)}, so its settings stay closed there. If it is yours, ${howTo(shown(unknown), deps)}`);
    }
    if (fromAnotherPage(req, known)) {
      return refuse(res, 403, `Codename: Kaiju's settings don't answer another page. If you opened them at ${shown(req.get('origin') ?? '')}, ${howTo('that address', deps)}`);
    }
    const type = req.get('content-type');
    const hasBody = Number(req.get('content-length') ?? 0) > 0 || req.get('transfer-encoding') !== undefined;
    if (!['GET', 'HEAD'].includes(req.method) && (type !== undefined || hasBody) && !/^application\/json\s*(;|$)/i.test(type ?? '')) {
      return refuse(res, 415, "Codename: Kaiju couldn't take that request: a change is sent as JSON.");
    }
    next();
  };
}

const escaped = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** The app's own stylesheet (its colours and type), as the built page links it; none when it isn't built. */
function appStyles(indexFile: string): string {
  try {
    return (fs.readFileSync(indexFile, 'utf8').match(/<link[^>]+rel="stylesheet"[^>]*>/g) ?? []).join('\n    ');
  } catch {
    return '';
  }
}

/** The page shown instead of the settings at an address Codename: Kaiju doesn't know: what to do about it. */
function refusalPage(address: string, deps: AddressDeps, indexFile: string): string {
  const helper = deps.helperAddress();
  const account = escaped(accountAt(deps));
  const known = hostOf(address) !== null;
  const name = known ? `<strong>${escaped(address)}</strong>` : 'this address';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light dark" />
    <link rel="icon" href="/favicon.ico" sizes="48x48" />
    <title>Address not approved · Codename: Kaiju</title>
    ${appStyles(indexFile)}
    <style>
      main { box-sizing: border-box; max-width: 640px; margin: 0 auto; padding: 40px 16px; overflow-wrap: anywhere; }
      /* The wordmark, as ui/src/app/shell/Wordmark.tsx draws it. */
      .brand { margin: 0 0 32px; font-size: 30px; line-height: 1; font-weight: 800; font-stretch: 75%; letter-spacing: -0.02em; white-space: nowrap; }
      .brand span { display: inline-block; position: relative; }
      .brand svg { position: absolute; left: 50%; top: 2.4px; width: 6px; height: 6px; margin-left: 3.9px; transform: translateX(-50%); fill: var(--accent); }
      h1 { margin: 0; font-size: 22px; line-height: 28px; font-weight: 700; }
      h2 { margin: 0; font-size: 17px; line-height: 24px; font-weight: 700; }
      p { margin: 0; }
      .sub { margin-top: 4px; color: var(--text-muted); }
      .box { margin-top: 24px; padding: 16px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); }
      ol { margin: 12px 0 0; padding-left: 24px; list-style: decimal; }
      li { padding-left: 4px; }
      li + li { margin-top: 12px; }
      a { display: inline-block; min-height: 24px; line-height: 24px; color: var(--accent-text); font-weight: 500; text-decoration: underline; text-underline-offset: 3px; }
      .note { display: block; color: var(--text-muted); font-size: 13px; }
      .after { margin-top: 16px; }
    </style>
  </head>
  <body>
    <main>
      <p class="brand font-display" role="img" aria-label="Codename: Kaiju">Codename:&nbsp;Ka<span>ı<svg viewBox="0 0 10 10"><path d="M1 0.6 L9.4 5 L1 9.4 Z" /></svg></span>ju</p>
      <h1>This address isn't approved yet</h1>
      <p class="sub">Codename: Kaiju doesn't know ${name}, so its settings stay closed here. Your players keep playing.</p>
      <section class="box" aria-labelledby="approve">
        <h2 id="approve">Is it your own address? Approve it once</h2>
        <ol>
          <li>${helper
    ? `At home, open <a href="${account}">${account}</a>.`
    : `On the computer Codename: Kaiju runs on, open <a href="${account}">${account}</a>.<span class="note">${escaped(String(deps.port))} is its port unless you changed it. From another device at home, use that computer's IP address instead of localhost.</span>`}</li>
          <li>On that page, under <strong>Web addresses</strong>, approve ${name}.</li>
          <li>Come back here and reload this page.</li>
        </ol>
      </section>
      <p class="after">Not your address? Don't approve it. Close this page: another website may have sent you here.</p>
    </main>
  </body>
</html>
`;
}

/** Decode percent-encoding and normalize slashes/dot segments as static-file serving resolves a path. */
function normalizePagePath(reqPath: string): string {
  let decoded = reqPath;
  try { decoded = decodeURIComponent(reqPath); } catch {}
  return path.posix.normalize(decoded.replace(/\\/g, '/'));
}

/** Whether a request path resolves to one of the settings app's pages (including static `index.html` spellings). */
export function isSettingsPage(reqPath: string): boolean {
  const normalized = normalizePagePath(reqPath);
  return /^\/(?:stremio(?:\/|$))?(?:index\.html)?$/i.test(normalized) || UI_PAGE_PATH.test(normalized) || OLD_UI_PATH.test(normalized);
}

/** At an unknown address, answer with the refusal page instead of serving the settings app. */
export function refuseUnknownPage(deps: AddressDeps, indexFile: string): RequestHandler {
  return (req, res, next) => {
    const unknown = unknownAddress(req, deps.known());
    if (unknown === null) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.status(403).type('html').send(refusalPage(unknown, deps, indexFile));
  };
}

/** In front of the settings app's pages: at an unknown address, the page that says how to approve it. */
export function settingsPageOnly(deps: AddressDeps, indexFile: string): RequestHandler {
  const refuse = refuseUnknownPage(deps, indexFile);
  return (req, res, next) => {
    if (!isSettingsPage(req.path)) return next();
    refuse(req, res, next);
  };
}

/** An address to approve, from one already checked as typed (`typedAddress`): its host, and its port when it has one. */
export const approvable = (base: string): string => new URL(base).host;

/** Whether the request came in at `address`, known by its approval alone. */
export function openedAt(req: Request, address: string): boolean {
  const name = hostOf(address)?.name;
  return name !== undefined && !ownName(name) && addressesOf(req).some(a => hostOf(a)?.name === name);
}
