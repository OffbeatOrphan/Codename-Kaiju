/**
 * Language helpers shared across indexer XML parsing, release merging, deduplication, and title lookups.
 */

import { isoLanguage, MAX_LANGUAGE_WORD_LENGTH } from '../biome/languageCode.js';

/** Most language or subtitle entries kept on one release. */
export const MAX_INDEXER_LANGUAGES = 32;
const MAX_SCANNED_LANGUAGE_SEGMENTS = 256;

const isSpace = (ch: number): boolean =>
  ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 11 || ch === 12
  || (ch >= 0x00a0 && /\s/.test(String.fromCharCode(ch)));

function trimBoundedLanguage(value: string, start = 0, end = value.length): string | undefined {
  let left = start;
  while (left < end && isSpace(value.charCodeAt(left))) left++;
  let right = end;
  while (right > left && isSpace(value.charCodeAt(right - 1))) right--;
  const span = right - left;
  return span > 0 && span <= MAX_LANGUAGE_WORD_LENGTH ? value.slice(left, right) : undefined;
}

/** Split a single Newznab language/subs attribute value into trimmed non-empty entries, bounded in length and count. */
export function splitIndexerLanguages(value: string): string[] {
  const out: string[] = [];
  const len = value.length;
  let start = 0;
  let segments = 0;
  while (start < len && out.length < MAX_INDEXER_LANGUAGES && segments < MAX_SCANNED_LANGUAGE_SEGMENTS) {
    let end = start;
    while (end < len) {
      const ch = value.charCodeAt(end);
      if (ch === 44 || ch === 59) break; // ',' or ';'
      end++;
    }
    segments++;
    const part = trimBoundedLanguage(value, start, end);
    if (part) out.push(part);
    start = end + 1;
  }
  return out;
}

/**
 * Combine indexer-reported language lists (audio or subtitle), preserving first-seen order and
 * removing empty, oversized, and case-insensitive duplicate entries up to MAX_INDEXER_LANGUAGES.
 * Returns undefined when empty.
 */
export function mergeLanguageLists(...lists: (readonly string[] | undefined)[]): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (out.length >= MAX_INDEXER_LANGUAGES) return out;
      if (typeof raw !== 'string') continue;
      const value = trimBoundedLanguage(raw);
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    if (out.length >= MAX_INDEXER_LANGUAGES) break;
  }
  return out.length > 0 ? out : undefined;
}

/** What an indexer says of the languages in a release: the spoken ones and the subtitles', in its own words. */
export interface SaidLanguages { indexerLanguages?: string[]; indexerSubtitles?: string[] }

/** What was said of the languages of one release found more than once, both lists merged; a list nobody gave has no key. */
export function mergeSaidLanguages(...found: SaidLanguages[]): SaidLanguages {
  const indexerLanguages = mergeLanguageLists(...found.map(r => r.indexerLanguages));
  const indexerSubtitles = mergeLanguageLists(...found.map(r => r.indexerSubtitles));
  return { ...(indexerLanguages ? { indexerLanguages } : {}), ...(indexerSubtitles ? { indexerSubtitles } : {}) };
}

/**
 * A title's original language as TMDB ('en', 'cn') or TVDB ('eng', 'jpn') writes it, as the one code its copies'
 * languages are compared with (`isoLanguage`). Its place is left out, but for Latin American Spanish. Undefined when
 * absent, undetermined or unknown.
 */
export function normalizeOriginalLanguage(code: unknown): string | undefined {
  if (typeof code !== 'string') return undefined;
  const raw = code.trim().toLowerCase();
  if (raw === 'cn') return 'zh'; // TMDB's own code for Cantonese
  return isoLanguage(raw === 'es-419' ? raw : raw.split(/[-_]/)[0]);
}
