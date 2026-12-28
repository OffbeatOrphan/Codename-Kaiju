/**
 * Result Deduplication
 *
 * Content-only passes that run before any user-preference filtering:
 *  - stripBareArchiveParts: drops non-release entries (par2/rar/nzb/etc.)
 *  - deduplicateByUrl: removes entries that share a download URL
 *
 * The same upload on several indexers is one Release, merged by Kaiju Search (`mergeReleases`), which replaced
 * the priority dedup.
 */

import { config } from '../config/index.js';
import { SEARCH_SWITCHES } from '../config/searchSwitches.js';
import { isBareArchivePart, matchedJunkKind, safeLogTitle, JUNK_EMOJI } from './junkFilter.js';
import { named } from '../utils/appLog.js';
import { mergeSaidLanguages } from '../utils/languageCodes.js';
import { oldestPubDate } from '../utils/uploadDate.js';

/**
 * Baseline junk filter — strips bare archive parts and NZB containers that
 * leak in from older indexer databases. These are never valid releases.
 * Runs before anything else so they don't reach parsing, dedup, or rules.
 */
export function stripBareArchiveParts(allResults: any[]): any[] {
  if (!SEARCH_SWITCHES.junkFilter || allResults.length === 0) return allResults;
  const dropped: { title: string; kind: string }[] = [];
  const kept = allResults.filter(r => {
    if (isBareArchivePart(r.title)) {
      dropped.push({ title: r.title, kind: matchedJunkKind(r.title) || 'junk' });
      return false;
    }
    return true;
  });
  if (dropped.length > 0) {
    console.log(`${JUNK_EMOJI} Junk filter: removed ${dropped.length} non-release(s) (${kept.length} remaining)`);
    for (const d of dropped) console.log(`   ✂️  "${named(safeLogTitle(d.title))}" (${d.kind})`);
  }
  return kept;
}

/**
 * Within-indexer content dedup — drops repeats of the same release returned
 * by the same indexer. Catches an indexer asked several ways (by IDs and by
 * name) that hands out a unique URL per call, defeating URL-dedup even when
 * the underlying release is identical.
 *
 * Key: indexerName|title|size|pubDate-as-epoch. pubDate distinguishes
 * re-uploads of the same release name + size from the same physical post
 * returned across different ID-method calls. pubDate is parsed to epoch
 * because one indexer can emit ISO-8601 for a call and RFC-822 for another.
 */
export function deduplicateByIndexerContent(allResults: any[]): any[] {
  if (allResults.length === 0) return allResults;
  const seen = new Map<string, number>();
  const duplicates: { title: string; indexer: string }[] = [];
  const deduped: any[] = [];
  for (const r of allResults) {
    const key = indexerContentKey(r);
    const existingIdx = seen.get(key);
    if (existingIdx !== undefined) {
      deduped[existingIdx] = { ...deduped[existingIdx], ...mergeSaidLanguages(deduped[existingIdx], r) };
      duplicates.push({ title: r.title, indexer: r.indexerName || 'Unknown' });
      continue;
    }
    seen.set(key, deduped.length);
    deduped.push(r);
  }
  if (duplicates.length > 0) {
    const byIndexer = new Map<string, number>();
    for (const d of duplicates) byIndexer.set(d.indexer, (byIndexer.get(d.indexer) || 0) + 1);
    const breakdown = [...byIndexer.entries()].map(([name, n]) => `${name}: ${n}`).join(', ');
    console.log(`🔁 Indexer-content dedup: removed ${duplicates.length} duplicate(s) [${breakdown}] (${deduped.length} remaining)`);
    for (const d of duplicates) console.log(`   ✂️  "${named(d.title)}" [${d.indexer}]`);
  }
  return deduped;
}

/** One release of one indexer, whatever link or date format it came with (deduplicateByIndexerContent's key; Kaiju
 *  Search's merge uses it too). */
export function indexerContentKey(r: { indexerName?: string; title?: string; size?: number; pubDate?: string }): string {
  const pubMs = r.pubDate ? Date.parse(r.pubDate) : 0;
  const pubKey = isNaN(pubMs) ? (r.pubDate || '') : pubMs;
  return `${r.indexerName || ''}|${(r.title || '').trim()}|${r.size || 0}|${pubKey}`;
}

/**
 * URL deduplication — removes results with identical download URLs.
 * First occurrence wins; subsequent duplicates are dropped.
 */
export function deduplicateByUrl(allResults: any[]): any[] {
  if (!SEARCH_SWITCHES.urlDedup || allResults.length === 0) return allResults;

  const seen = new Map<string, { idx: number; indexer: string }>(); // link → index + indexerName of first occurrence
  const duplicates: { title: string; indexer: string }[] = [];
  const deduped: any[] = [];
  for (const r of allResults) {
    if (!r.link) {
      deduped.push(r);
      continue;
    }
    const existing = seen.get(r.link);
    if (existing) {
      const pubDate = oldestPubDate(deduped[existing.idx].pubDate, r.pubDate);
      deduped[existing.idx] = {
        ...deduped[existing.idx],
        ...mergeSaidLanguages(deduped[existing.idx], r),
        ...(pubDate !== undefined ? { pubDate } : {}),
      };
      duplicates.push({ title: r.title, indexer: existing.indexer });
      continue;
    }
    seen.set(r.link, { idx: deduped.length, indexer: r.indexerName || 'Unknown' });
    deduped.push(r);
  }

  if (duplicates.length > 0) {
    console.log(`🔗 URL dedup: removed ${duplicates.length} duplicate(s) (${deduped.length} remaining)`);
    for (const d of duplicates) console.log(`   ✂️  "${named(d.title)}" (duplicate of ${d.indexer} result)`);
  }

  return deduped;
}
