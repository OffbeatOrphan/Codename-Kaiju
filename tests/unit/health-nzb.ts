// Shared setup for the health-check tests: a cached NZB with the named files and
// a fake news server holding (or not holding) every article. Not a test file.
import { after } from 'node:test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { rar5FirstArticle, rar5VideoFirstArticle, scrambledRarSet, startFakeNntp } from '../integration/parity/fake-nntp.mjs';

const servers: Array<{ close(): Promise<void> }> = [];
after(async () => { for (const s of servers) await s.close(); });

/**
 * A file in the NZB. `data`: the file's bytes, cut into `segs` articles (one
 * segment each); without it every article is filler (a RAR5 first article for
 * a `.rar` name). `bytes`: the size the NZB gives each article (default: the data's, or 1000). `subject`: the NZB
 * subject before ` yEnc (1/n)`, when not the quoted name. `numbers`: the segment numbers the NZB lists, one for each
 * article it leaves in (default: 1 to `segs`; '' leaves the number out). `total`: the subject's count (default: `segs`).
 */
export type F = { name: string; segs?: number; bytes?: number; data?: Buffer; subject?: string; numbers?: Array<number | ''>; total?: number; /** list the segments last first in the NZB, as some posters do */ reversed?: boolean };

function chunks(f: F): Buffer[] {
  const n = f.segs ?? 1;
  if (!f.data) return Array.from({ length: n }, () => /\.rar$/.test(f.name) ? rar5FirstArticle(0) : Buffer.alloc(100, 0x41));
  const size = Math.ceil(f.data.length / n);
  return Array.from({ length: n }, (_, i) => f.data!.subarray(i * size, (i + 1) * size));
}

function nzbXml(files: F[], tag: string, password?: string | string[], heads: string[] = [], encoding?: string): string {
  const metas = (typeof password === 'string' ? [password] : password ?? []).map(p => `<meta type="password">${p}</meta>`);
  const inner = [metas.join('') + (heads[0] ?? ''), ...heads.slice(1)];
  const head = inner.filter(Boolean).map(h => `<head>${h}</head>`).join('');
  const body = files.map(f => {
    const parts = chunks(f);
    const listed = (f.numbers ?? parts.map((_, i) => i + 1)).map(number => {
      const i = Math.min(Math.max(Number(number), 1), parts.length) - 1;
      return `<segment bytes="${f.bytes ?? (f.data ? parts[i].length : 1000)}"${number === '' ? '' : ` number="${number}"`}>${tag}-${f.name}-${i + 1}@fake</segment>`;
    });
    const segs = (f.reversed ? listed.reverse() : listed).join('');
    return `<file subject="${(f.subject ?? `"${f.name}"`).replaceAll('"', '&quot;')} yEnc (1/${f.total ?? parts.length})"><segments>${segs}</segments></file>`;
  }).join('');
  return `<?xml version="1.0"${encoding ? ` encoding="${encoding}"` : ''}?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${head}${body}</nzb>`;
}

/** The volumes `.r00` to `.r97` of an old-style set, one byte each: without them the set leaves volumes out. */
export const upToR97 = (stem: string): F[] => Array.from({ length: 98 }, (_, i) => ({ name: `${stem}.r${String(i).padStart(2, '0')}`, bytes: 1 }));

let n = 0;
/**
 * Cache an NZB with these files and start a fake news server for it.
 * `served` false leaves every article missing; `missing` names files whose
 * articles are missing. Returns the NZB URL, the news provider, the server
 * state (`reads`: ids whose bodies were read; `stats`: ids sampled with STAT) and
 * the server itself (`news`: its `body`, `drop` and `slow`).
 */
export async function nzbWithNews(files: F[], { served = true, password, heads, encoding, missing = [], url: urlOf = tag => `http://indexer.invalid/${tag}.nzb`, bodyDelayMs }: { served?: boolean; /** each a password meta of the NZB's, in order */ password?: string | string[]; /** raw XML of each <head> (the password metas open the first) */ heads?: string[]; /** the encoding the NZB's XML declaration names */ encoding?: string; missing?: string[]; /** the NZB's URL, from a tag unique to this NZB */ url?: (tag: string) => string; /** every BODY answered this late (a STAT at once) */ bodyDelayMs?: number } = {}) {
  const tag = `t${++n}`;
  const articles = new Map<string, Buffer>();
  if (served) {
    for (const f of files) {
      if (missing.includes(f.name)) continue;
      chunks(f).forEach((c, i) => articles.set(`${tag}-${f.name}-${i + 1}@fake`, c));
    }
  }
  const news = await startFakeNntp({ articles, ...(bodyDelayMs ? { delayMs: bodyDelayMs } : {}) });
  servers.push(news);
  const url = urlOf(tag);
  cacheNzbContent(url, nzbXml(files, tag, password, heads, encoding));
  return { url, provider: news.provider(), state: news.state, news };
}

/** A real archive from tests/fixtures/archives (see make.sh there). */
export function archiveFixture(name: string): Buffer<ArrayBuffer> {
  return readFileSync(new URL(`../fixtures/archives/${name}`, import.meta.url));
}

/** The segments scrub.py trimmed from each file, listed again between the ones it kept: a trimmed fixture's number gaps
 *  are the trimming's, not the capture's. */
const untrimmed = (xml: string) => xml.replace(/(<segments>)([\s\S]*?)(<\/segments>)/g, (_, open, body: string, close) => {
  const kept = new Map([...body.matchAll(/<segment bytes="(\d+)" number="(\d+)">([^<]*)<\/segment>/g)].map(m => [Number(m[2]), m]));
  const bytes = kept.get(2)?.[1] ?? '0';
  const file = kept.get(1)![3].split('-')[0];
  return open + Array.from({ length: Math.max(...kept.keys()) }, (_, i) =>
    kept.get(i + 1)?.[0] ?? `<segment bytes="${bytes}" number="${i + 1}">${file}-${i + 1}@fixture</segment>`).join('') + close;
});

/**
 * A captured NZB from tests/fixtures/nzbs (scrubbed, see scrub.py there), cached under a fresh URL, with a fake news
 * server holding every article except those of the files whose name contains one of `missing`. A `.gz` one is whole; a
 * trimmed one gets its trimmed segments back. A `.rar`'s lowest article is a RAR5 volume's, with a stored video's header.
 * `edit`: changes the NZB (after the trimmed segments are back).
 */
export async function capturedNzbWithNews(fixture: string, { missing = [], edit = xml => xml }: { missing?: string[]; edit?: (xml: string) => string } = {}) {
  const raw = readFileSync(new URL(`../fixtures/nzbs/${fixture}`, import.meta.url));
  const xml = edit(fixture.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : untrimmed(raw.toString('utf8')));
  const articles = new Map<string, Buffer>();
  for (const [, subject, body] of xml.matchAll(/<file [^>]*subject="([^"]*)"[^>]*>([\s\S]*?)<\/file>/g)) {
    if (missing.some(m => subject.includes(m))) continue;
    for (const [i, [, id]] of [...body.matchAll(/<segment [^>]*>([^<]+)<\/segment>/g)].entries()) {
      articles.set(id, i === 0 && subject.includes('.rar&quot;') ? rar5VideoFirstArticle(0) : Buffer.alloc(100, 0x41));
    }
  }
  const news = await startFakeNntp({ articles });
  servers.push(news);
  const url = `http://indexer.invalid/captured-${++n}.nzb`;
  cacheNzbContent(url, xml);
  return { url, provider: news.provider(), state: news.state };
}

/**
 * A 7z set named `<hash>.7z.001` ... `.004` (the 7z sets of real plays
 * were named `<hash>.7z.NNN`; this base is invented), its first
 * articles real 7z volumes.
 */
export function sevenZipSet() {
  return scrambledRarSet({ base: 'Xq7Lm2Pz9Rb4Vn8Kw3Ty5uhaF.7z', parts: 4, startAt: 1, width: 3, firstArticle: (v: number) => archiveFixture(`stored-split.7z.00${v + 1}`) });
}
