/**
 * Archive Grouper
 *
 * Groups multi-part archive files into sets, selects sample segments
 * spread across parts, identifies first archive parts for header inspection,
 * and collects all segments from split archives in proper order.
 */

import type { ArchiveInfo } from '../archive/index.js';
import type { NzbFile } from './types.js';
import { extractFilename, RANDOM_STEM } from './fileClassifier.js';
import { archiveVideos } from './altmountPassRule.js';

/**
 * Group archive files into multi-part sets by recognizing naming patterns.
 * Returns the largest group of related parts, sorted by part number.
 */
export function groupArchiveParts(archiveFiles: NzbFile[]): NzbFile[][] {
  const groups = new Map<string, { file: NzbFile; order: number }[]>();

  for (const file of archiveFiles) {
    const part = archivePartOf(extractFilename(file.subject).toLowerCase());
    if (part) {
      if (!groups.has(part.set)) groups.set(part.set, []);
      groups.get(part.set)!.push({ file, order: part.order });
    }
  }

  // Return all groups sorted by size (largest first), each sorted by part number
  return [...groups.values()]
    .filter(g => g.length > 1) // only multi-part groups
    .sort((a, b) => b.length - a.length)
    .map(g => g.sort((a, b) => a.order - b.order).map(e => e.file));
}

/** How a split set names its parts: `.partNN.rar`; `.rar`, `.rNN`, `.sNN`; `.7z.NNN`; `.zip.NNN`; or a number alone. */
export type PartNaming = 'part.rar' | 'rar' | '7z' | 'zip' | 'number';

export interface ArchivePart { set: string; order: number; naming: PartNaming }

/**
 * The set a (lower-cased) archive file name is a part of, its place in it and how it is named, or null for a name with no
 * part suffix (a single `.7z`, `.zip`).
 */
export function archivePartOf(filename: string): ArchivePart | null {
  // .part001.rar, .part002.rar, etc.
  const partRar = filename.match(/^(.+)\.part(\d+)\.rar$/);
  if (partRar) return { set: partRar[1], order: parseInt(partRar[2]), naming: 'part.rar' };

  // .rar + .r00, .r01, .r02, etc. (old-style)
  const rNN = filename.match(/^(.+)\.r(\d{2,3})$/);
  if (rNN) return { set: rNN[1], order: parseInt(rNN[2]) + 1, naming: 'rar' }; // +1 so .rar is part 0
  // Past .r99 the set goes on as .s00, .s01 ...
  const sNN = filename.match(/^(.+)\.s(\d{2})$/);
  if (sNN) return { set: sNN[1], order: parseInt(sNN[2]) + 101, naming: 'rar' };
  if (filename.endsWith('.rar')) return { set: filename.replace(/\.rar$/, ''), order: 0, naming: 'rar' };

  // .7z.001, .7z.002, etc.
  const sevenZ = filename.match(/^(.+)\.7z\.(\d{3})$/);
  if (sevenZ) return { set: sevenZ[1], order: parseInt(sevenZ[2]), naming: '7z' };

  // .zip.001, .zip.002, etc.
  const zipSplit = filename.match(/^(.+)\.zip\.(\d{3})$/);
  if (zipSplit) return { set: zipSplit[1], order: parseInt(zipSplit[2]), naming: 'zip' };

  // Generic split: .001, .002, etc. (including obfuscated hex names), and a Scrambled RAR set's two- and three-digit
  // names (.10 to .148) as one set: with three digits only, its .10 to .99 made no group
  const generic = filename.match(/^(.+)\.(\d{2,3})$/);
  if (generic) return { set: generic[1], order: parseInt(generic[2]), naming: 'number' };

  return null;
}

/** The name of the RAR volume at `order` (as `archivePartOf` counts, to .r99) in the set of the volume `name`, its number as wide. */
export function volumeNameLike(name: string, naming: PartNaming, order: number): string {
  const [, stem, digits = ''] = (naming === 'part.rar' ? /^(.+)\.part(\d+)\.rar$/i : /^(.+)\.r(?:ar|(\d+))$/i).exec(name)!;
  const numbered = (n: number) => String(n).padStart(digits.length || 2, '0');
  if (naming === 'part.rar') return `${stem}.part${numbered(order)}.rar`;
  return order === 0 ? `${stem}.rar` : `${stem}.r${numbered(order - 1)}`;
}

/**
 * `archivePartOf` for each of these files, read beside the others: `x.part1.rar` beside an `x.part1.r00` is the first
 * volume of that old-style set (named Part1), not part 1 of a `.partN.rar` set.
 */
export function archivePartsOf(files: NzbFile[]): Array<ArchivePart | null> {
  const names = files.map(f => extractFilename(f.subject).toLowerCase());
  const parts = names.map(archivePartOf);
  const oldStyle = new Set(parts.flatMap(p => (p?.naming === 'rar' && p.order > 0 ? [p.set] : [])));
  return parts.map((part, i) => {
    const stem = names[i].replace(/\.rar$/, '');
    return part?.naming === 'part.rar' && oldStyle.has(stem) ? { set: stem, order: 0, naming: 'rar' } : part;
  });
}

/** The end of a side set's name, beside the main one and with no episode in it: `name.subs.rar`, `name-proof.rar`. */
const SIDE_SET = /[ ._-](?:subs?|vobsubs?|subtitles?|proof|sample)(?:\.(?:7z|zip))?$/;
/** The most of the other sets' bytes the side sets may have together. A release's own name can end in Multi-Subs too. */
const SIDE_PART = 1 / 20;
/** A random file name, as `isCompressedArchive` takes one for an archive's. */
const RANDOM_NAME = new RegExp(`^${RANDOM_STEM}(?:\\.(?:7z|zip))?$`);

const bytesOf = (files: NzbFile[]) => files.reduce((sum, f) => sum + f.segments.reduce((s, seg) => s + seg.bytes, 0), 0);

export interface ArchiveSet { files: NzbFile[]; /** files with a random name each: their names can't tell one set from several */ random?: boolean }

/**
 * The archive sets the NZB's archive files make: a split set is one, each single archive one, and all files with a
 * random name of their own together one (a 96-part set; its par2 files can be among them). Subtitle, proof and
 * sample sets, told by their names, are left out when together they are small beside the rest.
 */
export function archiveSets(archiveFiles: NzbFile[]): ArchiveSet[] {
  const named = new Map<string, NzbFile[]>();
  const parts = archivePartsOf(archiveFiles);
  for (const [i, file] of archiveFiles.entries()) {
    const set = parts[i]?.set ?? extractFilename(file.subject).toLowerCase();
    const files = named.get(set);
    if (files) files.push(file); else named.set(set, [file]);
  }
  const main = [...named].filter(([name]) => !SIDE_SET.test(name));
  const side = [...named].filter(([name]) => SIDE_SET.test(name));
  const size = (sets: [string, NzbFile[]][]) => bytesOf(sets.flatMap(([, files]) => files));
  const sets = size(side) < size(main) * SIDE_PART ? main : [...named];
  const lone = sets.filter(([name, files]) => files.length === 1 && RANDOM_NAME.test(name));
  if (lone.length < 2) return sets.map(([, files]) => ({ files }));
  const alone = new Set(lone);
  return [...sets.filter(s => !alone.has(s)).map(([, files]) => ({ files })), { files: lone.flatMap(([, files]) => files), random: true }];
}

/**
 * True when the file list read from `checked`'s archive is the whole release's, so what it lacks the release lacks.
 * Never with several sets, nor when `checked` is a side set's. A 7z lists every file of its set. A
 * RAR part's header names only the file or files that part begins with (64 KB are read), and random names don't say
 * which files are one set: there the list is whole only when the sizes leave no room for another episode, half the
 * smallest listed video's size.
 */
export function listsWholeRelease(info: ArchiveInfo | null, checked: NzbFile, archiveFiles: NzbFile[]): boolean {
  const sets = archiveSets(archiveFiles);
  if (!info || sets.length !== 1) return false;
  const [set] = sets;
  if (!set.files.includes(checked)) return false;
  if (info.format === '7z' && !set.random) return true;
  const videos = archiveVideos(info);
  // The 7z parser gives no sizes: the one archive's own bytes, shared evenly by its videos.
  const listed = info.format === '7z' ? bytesOf([checked]) : info.files.reduce((sum, f) => sum + f.size, 0);
  const smallest = info.format === '7z' ? listed / videos.length : Math.min(...videos.map(f => f.size));
  return bytesOf(set.files) - listed < smallest / 2;
}

/**
 * Select sample segments spread across multiple archive parts.
 * Picks first segment from evenly-spaced parts, filling remaining
 * from the largest part using percentage-spread.
 */
export function selectMultiPartSamples(
  archiveFiles: NzbFile[],
  sampleCount: 3 | 7
): string[] {
  const partGroups = groupArchiveParts(archiveFiles);

  // If no multi-part groups found, fall back to single-file sampling
  if (partGroups.length === 0) return [];

  const parts = partGroups[0]; // largest group
  if (parts.length <= 1) return [];

  const samples: string[] = [];

  // Pick first segment from evenly-spaced parts
  const partCount = Math.min(parts.length, sampleCount);
  const step = parts.length / partCount;
  for (let i = 0; i < partCount; i++) {
    const partIndex = Math.min(Math.floor(i * step), parts.length - 1);
    const part = parts[partIndex];
    if (part.segments.length > 0) {
      samples.push(part.segments[0].messageId);
    }
  }

  // If we have fewer samples than sampleCount, fill from largest part using percentage-spread
  if (samples.length < sampleCount) {
    const largest = parts.reduce((a, b) => a.segments.length > b.segments.length ? a : b);
    const remaining = sampleCount - samples.length;
    const segs = largest.segments;
    for (let i = 0; i < remaining; i++) {
      const pct = (i + 1) / (remaining + 1);
      const idx = Math.floor(segs.length * pct);
      const id = segs[idx]?.messageId;
      if (id && !samples.includes(id)) {
        samples.push(id);
      }
    }
  }

  return [...new Set(samples)];
}

/**
 * Find the first part of a split archive set.
 * Only the first part has the archive signature/header needed for inspection.
 * Returns null if no recognizable first part is found.
 */
export function findFirstArchivePart(archiveFiles: NzbFile[]): NzbFile | null {
  for (const file of archiveFiles) {
    const filename = extractFilename(file.subject).toLowerCase();
    // .7z.001 — first 7z split part
    if (/\.7z\.001$/.test(filename)) return file;
    // .part001.rar or .part01.rar — first RAR new-style split
    if (/\.part0*1\.rar$/.test(filename)) return file;
    // .zip.001 — first ZIP split part
    if (/\.zip\.001$/.test(filename)) return file;
    // .001 — first generic split part
    if (/\.001$/.test(filename)) return file;
    // Single .rar (no .partNNN, no .rNN) — the main RAR file
    if (/\.rar$/.test(filename) && !/\.part\d+\.rar$/.test(filename)) return file;
    // Single .7z (no .NNN suffix) — non-split 7z
    if (/\.7z$/.test(filename)) return file;
    // Single .zip (no .NNN suffix) — non-split zip
    if (/\.zip$/.test(filename)) return file;
  }
  return null;
}

/**
 * Collect all segments from all parts of a split archive, in part order.
 * Needed for 7z end-of-archive metadata which spans the entire archive.
 */
export function collectAllArchiveSegments(archiveFiles: NzbFile[]): Array<{ messageId: string; bytes: number; number: number }> {
  const partGroups = groupArchiveParts(archiveFiles);
  if (partGroups.length === 0) {
    // Not a recognized multi-part set — return segments from the first file
    return archiveFiles[0]?.segments || [];
  }
  // Largest group (already sorted by part number from groupArchiveParts)
  const parts = partGroups[0];
  const allSegments: Array<{ messageId: string; bytes: number; number: number }> = [];
  let globalSegNum = 1;
  for (const part of parts) {
    // Sort segments within each part by number
    const sorted = [...part.segments].sort((a, b) => a.number - b.number);
    for (const seg of sorted) {
      allSegments.push({ messageId: seg.messageId, bytes: seg.bytes, number: globalSegNum++ });
    }
  }
  return allSegments;
}
