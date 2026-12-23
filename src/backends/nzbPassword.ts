/**
 * The password of an encrypted release, for the Yamata Reactor: from the NZB itself, the release's name or the NZB's
 * address, which the Reactor never sees. A line that repeats an address goes through `withoutPassword`.
 */

import { parseString } from 'xml2js';
import { keepOutOfLog, withoutBracedPasswords, type BoundedSecrets } from '../utils/appLog.js';

/** The meta types a password is given as: those the Reactor reads itself (nzb.rs). */
const PASSWORD_TYPES = new Set(['password', 'pass', 'pwd', 'password_hash']);

/** Maximum `<head>…</head>` byte length parsed synchronously: real NZB heads are a few hundred bytes. */
export const MAX_NZB_HEAD_BYTES = 64 * 1024;

/** Maximum number of braced passwords retained in the LRU log-redaction buffer. */
export const BRACED_PASSWORDS_MAX = 256;

const lowerName = (name: string): string => name.toLowerCase();

/** The password in the NZB's own head; none when two differ, as which one is right is not known. */
function passwordInNzb(nzb: string): string | undefined {
  // Only a bounded head slice is parsed: an NZB can be up to 256 MiB and lists tens of thousands of articles after it.
  const start = nzb.search(/<head[\s>]/i);
  if (start < 0) return undefined;
  const window = nzb.slice(start, start + MAX_NZB_HEAD_BYTES + 16);
  const close = /<\/head\s*>/i.exec(window);
  if (!close) return undefined;
  const headXml = window.slice(0, close.index + close[0].length);
  if (Buffer.byteLength(headXml, 'utf8') > MAX_NZB_HEAD_BYTES) return undefined;
  let metas: unknown;
  parseString(
    headXml,
    { async: false, normalizeTags: true, attrNameProcessors: [lowerName] },
    (err, parsed) => { if (!err) metas = parsed?.head?.meta; },
  );
  if (!Array.isArray(metas)) return undefined;
  const words = metas
    .filter(m => PASSWORD_TYPES.has(String(m?.$?.type).toLowerCase()))
    .map(m => String(m._ ?? '').trim())
    .filter(Boolean);
  return new Set(words).size === 1 ? words[0] : undefined;
}

const OPEN_BRACE_RE = /(?:\{|%7B){2}/gi;
const CLOSE_BRACE_RE = /(?:\}|%7D){2}/gi;

/** Every `{{…}}` in a name or an address, its braces maybe encoded, and what is in it as written. */
function allBraces(text: string): { start: number; end: number; inside: string }[] {
  if (!text.includes('{') && !text.includes('%')) return [];
  const out: { start: number; end: number; inside: string }[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    OPEN_BRACE_RE.lastIndex = cursor;
    const open = OPEN_BRACE_RE.exec(text);
    if (!open) break;
    const from = open.index + open[0].length;
    CLOSE_BRACE_RE.lastIndex = from;
    const close = CLOSE_BRACE_RE.exec(text);
    if (!close) break;
    const end = close.index + close[0].length;
    out.push({ start: open.index, end, inside: text.slice(from, close.index) });
    cursor = end;
  }
  return out;
}

/** Where the first `{{…}}` stands in a name or an address, its braces maybe encoded, and what is in it as written. */
function braces(text: string): { start: number; end: number; inside: string } | undefined {
  return allBraces(text)[0];
}

/** Where an address's query begins. Some indexers begin it with `&`. */
const queryStart = (address: string): number => address.search(/[?&]/);

function decodeBracedInside(address: string, found: { start: number; inside: string }): string {
  const query = queryStart(address);
  const written = query >= 0 && query < found.start ? found.inside.replaceAll('+', ' ') : found.inside;
  try { return decodeURIComponent(written); } catch { return written; }
}

function passwordInBraces(address: string): string | undefined {
  const found = braces(address);
  return found ? decodeBracedInside(address, found) : undefined;
}

function passwordInQuery(address: string): string | undefined {
  const query = queryStart(address);
  return query < 0 ? undefined : new URLSearchParams(address.slice(query + 1).split('#')[0]).get('password') ?? undefined;
}

/** The password for a release: the NZB's own, else `{{…}}` in its name, else in the NZB's address, else the address's
 *  `password=`. An empty one is none. */
export function passwordOf(source: { nzbUrl: string; title: string }, nzb: string): string | undefined {
  return passwordInNzb(nzb) || braces(source.title)?.inside || passwordInBraces(source.nzbUrl) || passwordInQuery(source.nzbUrl) || undefined;
}

const QUERY_SECRETS_RE = /([?&](?:password|pass|passwd|pwd|api_?key|download_?key|passkey|rsskey|key|token|auth|secret|pin|r)=)[^&#]*/gi;

/** An address with its password and indexer keys taken out, as a line may carry it. */
export function withoutPassword(address: string): string {
  return withoutBracedPasswords(address)
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]+@/i, '$1***@')
    .replace(QUERY_SECRETS_RE, '$1***');
}

/** The passwords in braces of the names and addresses grabbed, with their braces: the word alone is often the release's
 *  own name, by which lines are read. LRU-capped so neither this set nor the log matcher grows without bound. */
const bracedPasswords = new Set<string>();
const bracedLogSource: { version: number; readonly values: ReadonlySet<string> } = {
  version: 0,
  values: bracedPasswords,
};
keepOutOfLog((): { boundedSecrets: BoundedSecrets } => ({ boundedSecrets: bracedLogSource }));

function rememberBraced(entry: string): void {
  bracedPasswords.delete(entry);
  bracedPasswords.add(entry);
  while (bracedPasswords.size > BRACED_PASSWORDS_MAX) {
    const oldest = bracedPasswords.values().next().value;
    if (oldest === undefined) break;
    bracedPasswords.delete(oldest);
  }
  bracedLogSource.version += 1;
}

/** Keep a `{{…}}` password out of the app's log from here on, wherever the release's name or its address is repeated: a
 *  redirect's line, a step line, the Reactor's own. */
export function hideBracedPasswords(source: { nzbUrl: string; title: string }): void {
  for (const found of allBraces(source.title)) {
    if (found.inside) rememberBraced(`{{${found.inside}}}`);
  }
  for (const found of allBraces(source.nzbUrl)) {
    if (!found.inside) continue;
    const plain = decodeBracedInside(source.nzbUrl, found);
    if (plain) rememberBraced(`{{${plain}}}`);
  }
}
