/**
 * NZB Parser
 *
 * Downloads NZB files and parses their XML content.
 * Extracts file lists, segment information, and optional passwords
 * from NZB metadata, URL patterns, and query parameters.
 */

import { parseStringPromise } from 'xml2js';
import { proxyFetch, verifyProxyCircuit, ProxyCircuitAbortError } from '../proxy.js';
import type { NzbFile, NzbParseResult, NzbPassword } from './types.js';
import { BodyTooLargeError, limits } from '../limits.js';
import { sourceFailure } from '../backends/types.js';
import { cacheNzbContent, getCachedNzbContent } from './nzbContentCache.js';

/** Thrown when proxy IP changed between search and grab — grab must be skipped */
export class CircuitChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CircuitChangedError';
  }
}

/**
 * Download and parse an NZB file.
 * Extracts file list and optional password from NZB metadata.
 * `searchExitIp` is the proxy exit IP that was live when this candidate's
 * search ran. verifyProxyCircuit compares against it to detect search/grab
 * IP mismatch.
 */
export async function downloadAndParseNzb(nzbUrl: string, userAgent: string, indexerName?: string, searchExitIp?: string): Promise<NzbParseResult> {
  // Use cached NZB XML if available (populated by walkGrab or a prior health check)
  let nzbXml = getCachedNzbContent(nzbUrl);

  if (!nzbXml) {
    // Circuit verification: if the circuit changed since search, skip this
    // health check entirely rather than hitting the indexer with a mismatched IP.
    // Throws a tagged error so callers can distinguish it from real failures.
    try {
      await verifyProxyCircuit(nzbUrl, 'health-check', indexerName, searchExitIp);
    } catch (err) {
      if (err instanceof ProxyCircuitAbortError) {
        console.warn(`🔒 [health-check] Skipping health check: ${err.message} (${new URL(nzbUrl).hostname})`);
        throw new CircuitChangedError(err.message);
      }
      throw err;
    }
    try {
      const response = await proxyFetch(nzbUrl, {
        headers: { 'User-Agent': userAgent },
        maxBytes: limits.nzbBytes,
      }, indexerName);

      if (!response.ok) {
        throw new Error(`Failed to download NZB: ${response.status}`);
      }
      nzbXml = await response.text();
    } catch (err) {
      // Past the limit, with a proxy (proxyFetch itself throws) or without (reading the text does).
      if (err instanceof BodyTooLargeError) throw sourceFailure(`NZB is larger than the limit (${limits.nzbBytes} bytes), skipped`);
      throw err;
    }
    // Cache raw NZB XML so other consumers can reuse it without re-downloading
    cacheNzbContent(nzbUrl, nzbXml);
  }
  const parsed = await parseStringPromise(nzbXml);

  // Extract password from NZB <head> metadata
  let password: NzbPassword | undefined;
  const ownPassword = nzbOwnPassword(nzbXml, parsed.nzb?.head);
  if (ownPassword) {
    password = { value: ownPassword, from: 'nzb' };
    console.log(`  [health-check] NZB contains password metadata`);
  }

  // Check URL for password patterns: {{password}} or password=xxx
  if (!password) {
    const inBraces = passwordInBraces(nzbUrl);
    if (inBraces !== undefined) {
      password = { value: inBraces, from: 'url' };
      console.log(`  [health-check] NZB URL contains password pattern`);
    } else {
      try {
        const urlObj = new URL(nzbUrl);
        const urlPassword = urlObj.searchParams.get('password');
        if (urlPassword) {
          password = { value: urlPassword, from: 'url' };
          console.log(`  [health-check] NZB URL contains password parameter`);
        }
      } catch { /* ignore invalid URLs */ }
    }
  }

  const files: NzbFile[] = [];

  if (parsed.nzb?.file) {
    for (const file of parsed.nzb.file) {
      const subject = file.$.subject || '';
      const segments: Array<{ messageId: string; bytes: number; number: number }> = [];
      let hadDuplicateNumbers = false;

      if (file.segments?.[0]?.segment) {
        const seenNumbers = new Set<number>();
        for (const seg of file.segments[0].segment) {
          const isObj = typeof seg === 'object' && seg !== null;
          const rawId = isObj ? seg._ : String(seg);
          const messageId = typeof rawId === 'string' ? rawId : '';
          if (messageId.trim().length === 0) continue;
          const number = isObj ? (parseInt(seg.$?.number, 10) || 0) : 0;
          // Keep the first occurrence of each positive segment number in XML document order
          // (matching cleanNzb / stripDuplicateSegments); leave missing or <= 0 numbers untouched.
          if (number > 0) {
            if (seenNumbers.has(number)) {
              hadDuplicateNumbers = true;
              continue;
            }
            seenNumbers.add(number);
          }
          segments.push({
            messageId,
            bytes: isObj ? (parseInt(seg.$?.bytes, 10) || 0) : 0,
            number
          });
        }
      }

      // In segment-number order, whatever order the NZB lists them in: the archive header is the first segment.
      segments.sort((a, b) => a.number - b.number);
      files.push(hadDuplicateNumbers ? { subject, segments, hadDuplicateNumbers } : { subject, segments });
    }
  }

  return { files, password };
}

/** The password an address holds as {{password}}. */
function passwordInBraces(address: string): string | undefined {
  const open = address.indexOf('{{');
  const close = open < 0 ? -1 : address.indexOf('}}', open + 3);
  return close < 0 ? undefined : address.slice(open + 2, close);
}

// An NZB's text comes from whoever posted it and is read as the stream list opens, so what follows reads it once, and
// never again from each space or each tag that does not end.

/** What Go's strings.TrimSpace cuts off both ends (unicode.IsSpace is Unicode's White_Space): AltMount trims the
 *  NZB's password so. */
const SPACE_AT_ENDS = /^\p{White_Space}+|(?<!\p{White_Space})\p{White_Space}+$/gu;

/** The meta types AltMount v0.4.0 takes a password from, compared as Go's strings.EqualFold does (parser.go,
 *  extractNzbPassword). Of these letters only "s" folds to one outside ASCII (U+017F ſ); JavaScript lower-cases no
 *  other letter outside ASCII to one of them. */
const PASSWORD_TYPES = new Set(['password', 'pass', 'pwd', 'password_hash']);
const isPasswordType = (type: unknown) => typeof type === 'string' && PASSWORD_TYPES.has(type.replaceAll('ſ', 's').toLowerCase());

/**
 * The password of the NZB's own metadata, as AltMount v0.4.0 reads it (parser.go, extractNzbPassword): its NZB library
 * (javi11/nzbparser) keeps the metas of every <head> in a map by their type attribute, the last of a type winning.
 * AltMount takes the first password type in that map whose value, with the spaces around it cut off, is not empty. Go
 * gives a map's keys in a random order, so two such values that differ are none.
 */
function nzbOwnPassword(nzbXml: string, heads: unknown): string | undefined {
  if (!Array.isArray(heads)) return undefined;
  if (rawPasswordMetaIsNotItsText(nzbXml)) {
    console.log(`  [health-check] NZB password metadata not counted: AltMount reads it as raw XML, which differs from its text`);
    return undefined;
  }
  const byType = new Map<string, string>();
  for (const meta of heads.flatMap(head => head?.meta ?? [])) {
    if (isPasswordType(meta.$?.type)) byType.set(meta.$.type, meta._ ?? '');
  }
  const values = new Set([...byType.values()].map(v => v.replace(SPACE_AT_ENDS, '')).filter(Boolean));
  if (values.size > 1) {
    console.log(`  [health-check] NZB password metadata not counted: ${values.size} password types differ, and AltMount takes any one`);
    return undefined;
  }
  const [value] = values;
  if (value && /[^\x00-\x7f]/.test(value) && namesAnEncodingOtherThanUtf8(nzbXml)) {
    console.log(`  [health-check] NZB password metadata not counted: it is not all ASCII and the NZB names an encoding AltMount reads it in`);
    return undefined;
  }
  return value;
}

/** Whether an XML declaration names an encoding other than UTF-8. AltMount's NZB library reads the XML in the encoding
 *  it names (golang.org/x/net/html/charset); the health check reads it as UTF-8, so outside ASCII they differ. */
function namesAnEncodingOtherThanUtf8(nzbXml: string): boolean {
  // One that names none is read up to its ">", where the next begins.
  const declarations = nzbXml.matchAll(/<\?xml\b[^>]*?(?:\bencoding\s*=\s*["']([^"']*)|>|$)/gi);
  return [...declarations].some(m => m[1] !== undefined && m[1].toLowerCase() !== 'utf-8');
}

/**
 * Each meta's opening tag: its attributes (a quoted value may hold ">") and where the text after it starts. Text in which
 * such a tag never ends (a quote left open) is read once, however many tags start in it: what follows a quote opened
 * outside another is the same for all of them.
 */
function* metaTags(xml: string): Generator<{ attributes: string; textStart: number }> {
  const mark = /[>"']/g;
  const markFrom = (from: number): number => {
    mark.lastIndex = from;
    return mark.exec(xml)?.index ?? xml.length;
  };
  const opened = new Set<number>(); // the quotes a tag before this one opened: it did not end after them
  let firstMark = 0;
  let textStart = 0;
  for (const { index } of xml.matchAll(/<meta\b/gi)) {
    if (index < textStart) continue; // in a quoted value of the tag before
    const start = index + '<meta'.length;
    if (firstMark < start) firstMark = markFrom(start);
    let at = firstMark;
    while (at < xml.length && xml[at] !== '>' && !opened.has(at)) {
      opened.add(at);
      const close = xml.indexOf(xml[at], at + 1);
      at = close < 0 ? xml.length : markFrom(close + 1);
    }
    if (xml[at] !== '>') continue;
    textStart = at + 1;
    yield { attributes: xml.slice(start, at), textStart };
  }
}

/**
 * Whether the NZB holds a meta that may be a password one whose raw inner XML is not its text: an entity, CDATA, a
 * comment or an element in it. AltMount's NZB library takes a meta's raw inner XML (`xml:",innerxml"`), xml2js its
 * decoded text, so the two would try different passwords. Read on the raw XML and wider than needed: any meta whose
 * attributes hold "pass", "pwd" or an entity.
 */
function rawPasswordMetaIsNotItsText(nzbXml: string): boolean {
  for (const { attributes, textStart } of metaTags(nzbXml)) {
    if (attributes.endsWith('/') || !/pass|pwd|&/i.test(attributes)) continue;
    const textEnd = nzbXml.indexOf('</meta', textStart);
    if (/[&<]/.test(nzbXml.slice(textStart, textEnd < 0 ? undefined : textEnd))) return true;
  }
  return false;
}
