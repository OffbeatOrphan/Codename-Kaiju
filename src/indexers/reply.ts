/**
 * What an indexer answered, as the Cooldown is told it, and the one log line an answer other than a success leaves:
 * the indexer, the kind of request, the status, how long it asks to be left alone, its protection's request number
 * and its own words. The words may repeat what was sent, so every key, password and login of the request is taken out here (one that is
 * not saved yet is unknown to the app's log), and its names are handed to the log to hide (src/utils/appLog.ts).
 */
import { pathKeysOf, shownAddress, withoutSavedSecrets } from '../config/savedSecrets.js';
import { parseNewznabErrorTag } from '../parsers/newznabError.js';
import { alone, cleanLog, formsOf, HIDDEN, HIDDEN_NAME, named, rawQueryPairs, stripBracedPasswords, urlSecrets, withoutBracedPasswords } from '../utils/appLog.js';

/** How much of a body is looked at for what the indexer says. */
export const REPLY_START = 16 * 1024;
/** The most of an indexer's words a line shows. */
const WORDS_SHOWN = 200;

export interface IndexerReply {
  status: number;
  /** Names in lower case. */
  headers: Map<string, string>;
  /** The start of the body, at most REPLY_START. */
  body: string;
  /** A Newznab error, sent with any status. */
  error?: { code?: string; description?: string };
}

export const isSuccess = (status: number) => status >= 200 && status < 300;

export function replyOf(status: number, headers: Map<string, string>, whole: string): IndexerReply {
  const body = whole.slice(0, REPLY_START);
  const at = body.search(/<error(?=\s|\/|>)/i);
  // In a good answer an `<error` after the list, the capabilities or the NZB began is part of a text in it.
  const isError = at >= 0 && !(isSuccess(status) && /<(?:rss|caps|nzb)\b/i.test(body.slice(0, at)));
  const error = isError ? parseNewznabErrorTag(body) : null;
  return { status, headers, body, ...(error ? { error } : {}) };
}

/** A request's fields that say nothing of who asks or for what. */
const PLAIN_FIELDS = new Set(['t', 'extended', 'cat', 'limit', 'offset', 'season', 'ep', 'o']);
/** Those that name a title. */
const NAME_FIELDS = new Set(['q', 'imdbid', 'tmdbid', 'tvdbid', 'tvmazeid', 'rid', 'traktid']);
/** Minimum length for case-insensitive secret matching. */
const CASE_FOLD_MIN = 8;

const NAMED_XML: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };

/** Decodes named and numeric XML character references in one pass. */
export const unescapeXml = (s: string): string =>
  s.replace(/&(?:#x([0-9a-f]{1,7})|#(\d{1,8})|(quot|apos|lt|gt|amp));/gi, (all, hex?: string, dec?: string, entity?: string) => {
    if (entity) return NAMED_XML[entity.toLowerCase()];
    const cp = hex ? parseInt(hex, 16) : parseInt(dec!, 10);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return all;
    return String.fromCodePoint(cp);
  });

/** Raw and URL-encoded forms of a title or search query. */
function nameFormsOf(value: string): string[] {
  const out = [value];
  try {
    const encoded = encodeURIComponent(value);
    out.push(encoded, encoded.replace(/%../g, h => h.toLowerCase()), encoded.replace(/%20/g, '+'), encodeURI(value));
  } catch { /* half a character */ }
  return [...new Set(out.filter(v => v.length >= 3))].sort((a, b) => b.length - a.length);
}

/** The request's own secrets out of `text`, and its names as the log may show them. */
function withoutWhatWasSent(
  text: string,
  urls: string[],
  params: Record<string, unknown>,
  names: string[],
  mask: string,
  cleanBraced: (s: string) => string,
): string {
  const sent: [string, string][] = Object.entries(params).map(([k, v]) => [k, String(v)]);
  const secrets: string[] = [];
  for (const url of new Set(urls)) {
    if (!url) continue;
    const noFrag = url.split('#', 1)[0];
    // Some indexers begin the query with `&`.
    const at = noFrag.search(/[?&]/);
    const address = at < 0 ? noFrag : noFrag.slice(0, at);
    const query = at < 0 ? '' : noFrag.slice(at + 1);
    sent.push(...new URLSearchParams(query), ...rawQueryPairs(query));
    const login = urlSecrets(address);
    secrets.push(...login.secrets, ...login.usernames, ...pathKeysOf(address));
  }
  let out = text;
  const hideName = (value: string) => {
    const shown = named(value);
    if (shown !== HIDDEN_NAME) return;
    const forms = [...new Set([...nameFormsOf(value), ...nameFormsOf(cleanBraced(value))])].sort((a, b) => b.length - a.length);
    for (const form of forms) out = out.replace(new RegExp(alone(form), 'giu'), () => shown);
  };
  for (const name of names) hideName(name);
  for (const [field, value] of sent) {
    if (NAME_FIELDS.has(field.toLowerCase())) hideName(value);
    else if (!PLAIN_FIELDS.has(field.toLowerCase())) secrets.push(value);
  }
  const forms = [...new Set(secrets.filter(s => s.length >= 3).flatMap(formsOf))].sort((a, b) => b.length - a.length);
  for (const form of forms) out = out.replace(new RegExp(alone(form), form.length >= CASE_FOLD_MIN ? 'giu' : 'gu'), () => mask);
  return out;
}

const EMBEDDED_URL = /https?:\/\/[^\s"'<>`]+/gi;

/** Removes logins, queries, fragments and long path keys from any web address echoed in indexer words. */
function stripEmbeddedUrls(text: string, mask: string): string {
  return text.replace(EMBEDDED_URL, (found) => {
    let safe = shownAddress(found).replace(/&.*$/s, '');
    for (const piece of pathKeysOf(safe)) safe = safe.replace(piece, mask);
    return safe;
  });
}

/** Cleans indexer-supplied words for display, storage or error messages: decoded, single-line, scrubbed and bounded. */
export function cleanIndexerWords(
  raw: string,
  opts: { url?: string; finalUrl?: string; params?: Record<string, unknown>; names?: string[]; maxChars: number; mask?: string; unescape?: boolean },
): string {
  const mask = opts.mask ?? '•••';
  const unescaped = opts.unescape === false ? raw : unescapeXml(raw);
  const noBraced = stripBracedPasswords(unescaped);
  const urls = [opts.url ?? '', ...(opts.finalUrl ? [opts.finalUrl] : [])];
  const noSent = withoutWhatWasSent(noBraced, urls, opts.params ?? {}, opts.names ?? [], mask, stripBracedPasswords);
  const noUrls = stripEmbeddedUrls(noSent, mask);
  const oneLine = noUrls.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return withoutSavedSecrets(oneLine, opts.maxChars, mask);
}

/** What the indexer said in words: its error's text, visible text of an HTML/XML error page (title only for a
 *  protection challenge page), or an answer in plain text. */
export function wordsOf(reply: IndexerReply): string {
  if (reply.error) return reply.error.description ?? '';
  if (/^\s*</.test(reply.body)) {
    const title = (/<title[^>]*>([^<]*)/i.exec(reply.body)?.[1] ?? '').replace(/\s+/g, ' ').trim();
    if (title && (/just a moment/i.test(title) || reply.headers.get('cf-mitigated') === 'challenge')) return title;
    const text = reply.body
      .replace(/<(?:script|style|head)\b[^>]*>[\s\S]*?(?:<\/(?:script|style|head)>|$)/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return title;
    if (!title || text.toLowerCase().startsWith(title.toLowerCase())) return text;
    return `${title} ${text}`;
  }
  return reply.body;
}

/** Logs an answer that is no success; a success leaves nothing. `indexer`: its name, none when it is not saved yet. */
export function logRefusal(reply: IndexerReply, asked: { indexer?: string; kind: string; url: string; finalUrl?: string; params?: Record<string, unknown>; names?: string[] }): void {
  if (isSuccess(reply.status) && !reply.error) return;
  const names = asked.names ?? [];
  for (const name of names) named(name);
  const urls = [asked.url, ...(asked.finalUrl ? [asked.finalUrl] : [])];
  // Clean everything before cutting so no secret, password or title is split across the cut edge.
  const clean = (text: string, most: number) => {
    const unescaped = unescapeXml(text);
    const noBraced = withoutBracedPasswords(unescaped);
    const noSent = withoutWhatWasSent(noBraced, urls, asked.params ?? {}, names, HIDDEN, withoutBracedPasswords);
    const noSaved = withoutSavedSecrets(noSent, undefined, HIDDEN);
    const oneLine = noSaved.replace(/[\s\p{Cc}]+/gu, ' ').trim();
    return cleanLog(oneLine).replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, most);
  };
  const header = (name: string) => {
    const value = reply.headers.get(name.toLowerCase());
    return value ? [`${name} ${clean(value, 64)}`] : [];
  };
  const words = clean(wordsOf(reply), WORDS_SHOWN);
  const said = [`status ${reply.status}`, ...header('Retry-After'), ...header('cf-ray'),
    ...(reply.error ? [`error ${reply.error.code ?? 'without a code'}`] : []), ...(words ? [`"${words}"`] : [])];
  const who = asked.indexer === undefined ? 'An indexer not saved yet' : String(asked.indexer).replace(/\s+/g, ' ');
  console.warn(`🚧 ${who} answered a ${asked.kind} request with ${said.join(', ')}`);
}
