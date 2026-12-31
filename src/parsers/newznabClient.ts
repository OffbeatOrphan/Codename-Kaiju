/**
 * Newznab XML parsing and indexer capabilities discovery.
 *
 * Provides shared parsers for Newznab RSS XML responses, including
 * pagination metadata extraction and the ?t=caps endpoint.
 */

import { parseStringPromise } from 'xml2js';
import { NZBSearchResult, IndexerCaps } from '../types.js';
import { userAgent } from '../userAgent.js';
import { askThroughDoor } from '../indexers/door.js';
import { cleanIndexerWords } from '../indexers/reply.js';
import { CAPS_VERSION } from '../config/capsMigration.js';
import { capReleaseName } from './metadataParsers.js';
import { MAX_INDEXER_LANGUAGES, mergeLanguageLists, splitIndexerLanguages } from '../utils/languageCodes.js';

// Parsed response with pagination metadata
export interface NewznabParsedResponse {
  results: NZBSearchResult[];
  isList: boolean;   // a Newznab list, an empty one too; false for a web page and the like, which reads as no results
  total?: number;    // from <newznab:response total="...">
  offset?: number;   // from <newznab:response offset="...">
  apiLimits?: ApiLimits; // from <newznab:apilimits>, when the indexer reports its day's use
}

/** The day's use an indexer reports in a search reply: searches (api) and NZB downloads (grab), each with its limit. */
export interface ApiLimits {
  searches?: number;
  searchesMax?: number;
  downloads?: number;
  downloadsMax?: number;
}

/** <newznab:apilimits apiCurrent="16" apiMax="100" grabCurrent="3" grabMax="25"/>; names in any case, any may be missing. */
function apiLimitsOf(channel: any): ApiLimits | undefined {
  const a = channel?.['newznab:apilimits']?.[0]?.$;
  if (!a) return undefined;
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(a)) lower[k.toLowerCase()] = String(v);
  const num = (k: string) => (/^\d+$/.test(lower[k] ?? '') ? Number(lower[k]) : undefined);
  const limits = { searches: num('apicurrent'), searchesMax: num('apimax'), downloads: num('grabcurrent'), downloadsMax: num('grabmax') };
  return Object.values(limits).some((v) => v !== undefined) ? limits : undefined;
}

/**
 * A Newznab error reply, `<error code="100" description="Incorrect user credentials"/>`. Indexers send one with HTTP 200
 * for a wrong or reset key, a reached limit and the like, so it is a failed request, never "no results".
 */
export class NewznabErrorReply extends Error {
  readonly code: string;
  readonly description: string;
  constructor(code: string, description: string, asked?: { url?: string; finalUrl?: string; params?: Record<string, unknown> }) {
    const cleanCode = String(code ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 32);
    const cleanDescription = cleanIndexerWords(String(description ?? ''), { ...asked, maxChars: 200, unescape: false });
    super(`the indexer answered error ${cleanCode}: ${cleanDescription}`);
    this.name = 'NewznabErrorReply';
    this.code = cleanCode;
    this.description = cleanDescription;
  }
}

function appendBoundedLanguages(target: string[], raw: string): void {
  if (target.length >= MAX_INDEXER_LANGUAGES) return;
  for (const entry of splitIndexerLanguages(raw)) {
    target.push(entry);
    if (target.length >= MAX_INDEXER_LANGUAGES) break;
  }
}

// Shared Newznab XML parser with pagination metadata
// Extracts NZBSearchResult[] plus total/offset from <newznab:response>; throws NewznabErrorReply for an error reply.
export async function parseNewznabXmlWithMeta(
  xmlData: string,
  asked?: { url?: string; finalUrl?: string; params?: Record<string, unknown> },
): Promise<NewznabParsedResponse> {
  const parsed = await parseStringPromise(xmlData);
  const error = parsed?.error?.$;
  if (error) throw new NewznabErrorReply(String(error.code ?? ''), String(error.description ?? ''), asked);

  // Extract pagination from <newznab:response offset="0" total="500" />
  let total: number | undefined;
  let offset: number | undefined;
  const apiLimits = apiLimitsOf(parsed.rss?.channel?.[0]);
  const newznabResponse = parsed.rss?.channel?.[0]?.['newznab:response']?.[0];
  if (newznabResponse?.$) {
    total = parseInt(newznabResponse.$.total, 10) || undefined;
    offset = parseInt(newznabResponse.$.offset, 10) || undefined;
  }

  const isList = Array.isArray(parsed.rss?.channel);
  if (!parsed.rss?.channel?.[0]?.item) {
    return { results: [], isList, total, offset, apiLimits };
  }

  const items = parsed.rss.channel[0].item;

  const results = items.map((item: any) => {
    const attrs: any = {};
    const rawLanguages: string[] = [];
    const rawSubtitles: string[] = [];

    // Collect attributes from all possible namespaced element sources.
    const attrSources = [
      item['newznab:attr'],
      item['newznab:attrs'],
      item.attr,
      item.attrs,
    ];
    for (const source of attrSources) {
      if (!Array.isArray(source)) continue;
      for (const attr of source) {
        if (attr?.$?.name && attr.$.value !== undefined) {
          const key = attr.$.name.toLowerCase();
          const val = String(attr.$.value);
          if (attrs[key] === undefined) attrs[key] = attr.$.value;
          if (key === 'language') appendBoundedLanguages(rawLanguages, val);
          else if (key === 'subs' || key === 'subtitles') appendBoundedLanguages(rawSubtitles, val);
        }
      }
    }

    const indexerLanguages = mergeLanguageLists(rawLanguages);
    const indexerSubtitles = mergeLanguageLists(rawSubtitles);

    // Size: prefer newznab:attr, fall back to <enclosure length="...">
    const enclosureLength = item.enclosure?.[0]?.$?.length;
    const size = parseInt(attrs.size || enclosureLength || '0', 10);

    return {
      // Cut where it is read, so every reader after this (Search Flow, the matcher, the parser) gets a short name.
      title: capReleaseName((() => { const raw = item.title?.[0] || ''; if (!raw.includes('%')) return raw; try { return decodeURIComponent(raw); } catch { return raw; } })()),
      link: item.link?.[0] || item.guid?.[0]?._ || item.guid?.[0] || '',
      size,
      pubDate: item.pubDate?.[0] || '',
      category: attrs.category || '',
      ...(indexerLanguages ? { indexerLanguages } : {}),
      ...(indexerSubtitles ? { indexerSubtitles } : {}),
      attributes: attrs,
    };
  });

  return { results, isList, total, offset, apiLimits };
}

/** One kind of search on a caps reply's <searching> line: its params; [] when it says available="no"; undefined when
 *  it cannot be read (no such line, or no supportedParams): unknown, so Kaiju Search asks by IMDb (idWaysOf). */
function searchParams(line: any): string[] | undefined {
  const at = line?.$;
  if (!at) return undefined;
  if (at.available === 'no') return [];
  if ((at.available !== undefined && at.available !== 'yes') || typeof at.supportedParams !== 'string') return undefined;
  return at.supportedParams.split(',').map((p: string) => p.trim().toLowerCase()).filter(Boolean);
}

/** The caps a parsed (xml2js) Newznab caps reply holds, or undefined when it has no <searching> block: a Newznab
 *  <error> (a wrong key, a reached limit) is sent with HTTP 200 and holds none. The Newznab fetch reads caps through
 *  this. */
export function capsOfReply(parsed: any): IndexerCaps | undefined {
  const searching = parsed?.caps?.searching?.[0];
  if (!searching || typeof searching !== 'object') return undefined;
  return { version: CAPS_VERSION, movieSearchParams: searchParams(searching['movie-search']?.[0]),
    tvSearchParams: searchParams(searching['tv-search']?.[0]) };
}

/**
 * Fetch indexer capabilities via the Newznab ?t=caps endpoint.
 * Parses the <searching> block to discover supported params for movie-search and tv-search.
 * `local`: the indexer is one the owner added at a local address (src/indexers/indexerPlace.ts). `indexer`: its name,
 * absent for one not saved yet. `wholeMs`: the most the whole answer may take, from when it is asked.
 */
export async function fetchIndexerCaps(
  url: string,
  apiKey: string,
  local = false,
  { indexer, wholeMs, notAsSaved }: { indexer?: string; wholeMs?: number; notAsSaved?: boolean } = {},
): Promise<IndexerCaps> {
  const params = { t: 'caps', apikey: apiKey };
  const { body: reply, finalUrl } = await askThroughDoor(url, {
    indexer, notAsSaved, kind: 'caps', for: { what: 'page' }, local, wholeMs,
    params,
    timeoutMs: 10000,
    headers: { 'User-Agent': userAgent() },
  });

  const parsed = await parseStringPromise(reply);
  const caps = capsOfReply(parsed);
  if (!caps) {
    const e = parsed?.error?.$;
    throw e
      ? new NewznabErrorReply(String(e.code ?? ''), String(e.description ?? ''), { url, finalUrl, params })
      : new Error('no <searching> block in the caps reply');
  }

  const shown = (ps?: string[]) => (ps ? `[${ps.join(', ')}]` : 'unknown');
  console.log(`🔍 Caps discovered: movie=${shown(caps.movieSearchParams)}, tv=${shown(caps.tvSearchParams)}`);
  return caps;
}
