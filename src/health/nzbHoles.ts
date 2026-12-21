/**
 * NZB holes: an article the NZB leaves out of a file the video needs, or whole volumes of its RAR set. The Health
 * check samples only articles the NZB lists, so it cannot see one that is not listed; AltMount then refuses the Source,
 * or fills the gap in a file.
 *
 * A hole is a number missing between 1 and the highest one listed for that file. Never the subject's count
 * (`yEnc (1/293)`) nor the post's (`[25/51]`): posters write wrong ones, and such Sources play.
 *
 * A RAR set lacks a volume when one is missing, by the volumes' names, below the highest one listed (`missingVolume`).
 *
 * The dead mark it leads to is for good, so whatever cannot be judged has no hole:
 * - a file with a number under 1 (numbers from 0, or a segment without one), with a number twice, or named more than once
 *   in the NZB;
 * - an archive whose names do not say it is one RAR or 7z set (`isOneSet`): number-named and random names, where a par2
 *   file can be among them, and two archives of one stem (`film.rar` beside `film.part01.rar`);
 * - an NZB with several videos or archive sets, unless each one the video can come from has a hole (`choicesFor`);
 * - a video or an archive beside other files half its size or more (not par2): the video can be in those;
 * - for a missing volume: a lone volume, a 7z set, and an NZB with a file that can be the volume under another name
 *   (`largestUnknown`), also in another archive set that can be the rest of this one (`otherHasVolume`).
 */

import type { NzbFile } from './types.js';
import { extractFilename, postedBytes, quotedFilename, VIDEO_EXTENSIONS } from './fileClassifier.js';
import { archivePartsOf, archiveSets, volumeNameLike, type ArchivePart, type ArchiveSet, type PartNaming } from './archiveGrouper.js';

/** What the NZB leaves out: an article (its number, and the file's name), or whole volumes of a RAR set (no `article`;
 *  `file` is the lowest one's name). */
export interface NzbHole { article?: number; file: string }

const nameOf = (file: NzbFile): string => extractFilename(file.subject).toLowerCase();

/** The lowest article number the NZB leaves out of a file; undefined with none, or when its numbers can't be judged. */
function leftOut(file: NzbFile): number | undefined {
  if (file.hadDuplicateNumbers) return undefined;
  const numbers = file.segments.map(s => s.number).sort((a, b) => a - b);
  if (numbers.some((n, i) => n < 1 || n === numbers[i - 1])) return undefined;
  const at = numbers.findIndex((n, i) => n !== i + 1);
  return at < 0 ? undefined : at + 1;
}

/** One way the NZB can hold the video: a video file, or an archive set's volumes. `names` tell its
 *  episode; `judged`: its names say what it is; `missingVolume`: the lowest volume its NZB leaves out. */
interface Choice { files: NzbFile[]; names: string[]; judged: boolean; missingVolume?: string }

/** A name that gives one episode alone, as SxxEyy: not a range or a chain (`S05E12-E14`, `S05E12E13`, `S05E12-14`). */
const ONE_EPISODE = /(?<![a-z0-9])s\d{1,2}[ ._-]?e\d{1,3}(?!\d)(?![^a-z0-9]*(?:(?:to|and)[^a-z0-9]*)?e\d)(?![ ._]?-[ ._]?\d{1,3}(?!\d))/gi;

/**
 * The choices the asked episode's video can come from: those named for it, when each other one is named for one other
 * episode (a pack with a file or a set an episode). Else every one: a name that says less can be the episode's own, and
 * the one named for it an extra.
 */
function choicesFor(all: Choice[], episodePattern?: string): Choice[] {
  if (!episodePattern) return all;
  const asked = new RegExp(episodePattern, 'i');
  const wanted = all.filter(c => c.names.some(n => asked.test(n)));
  const chosen = new Set(wanted);
  const others = all.filter(c => !chosen.has(c));
  const anotherEpisodes = (c: Choice) => c.names.every(n => n.match(ONE_EPISODE)?.length === 1);
  return wanted.length > 0 && others.every(anotherEpisodes) ? wanted : all;
}

/** The worst hole (a missing volume, then the lowest article: one at a volume's start) when every choice of the asked episode's has one.
 *  `episodeOnly`: the NZB has other choices, for other episodes. */
function holeInEvery(all: Choice[], files: NzbFile[], episodePattern?: string): (NzbHole & { episodeOnly: boolean }) | undefined {
  const choices = choicesFor(all, episodePattern);
  const known = new Set(all.flatMap(c => c.files));
  const unknown = files.filter(f => !known.has(f) && !nameOf(f).endsWith('.par2'));
  if (postedBytes(unknown) * 2 >= postedBytes(choices.flatMap(c => c.files))) return undefined;
  const named = new Map<string, number>();
  for (const f of files) named.set(nameOf(f), (named.get(nameOf(f)) ?? 0) + 1);
  const holes = choices.map((choice): NzbHole[] => {
    if (choice.missingVolume !== undefined) return [{ file: choice.missingVolume }];
    return (choice.judged ? choice.files : []).flatMap(f => {
      const article = named.get(nameOf(f)) === 1 ? leftOut(f) : undefined;
      return article === undefined ? [] : [{ article, file: extractFilename(f.subject) }];
    });
  });
  if (holes.length === 0 || holes.some(h => h.length === 0)) return undefined;
  return { ...holes.flat().reduce((a, b) => ((b.article ?? 0) < (a.article ?? 0) ? b : a)), episodeOnly: choices.length < all.length };
}

/** The hole in the NZB's plain video. `names`: the names AltMount gets the files by, where the episode is read. */
export function holeInVideo(videoFiles: NzbFile[], names: string[], files: NzbFile[], episodePattern?: string) {
  return holeInEvery(videoFiles.map((f, i) => ({ files: [f], names: [names[i]], judged: true })), files, episodePattern);
}

/** Each file's place in a RAR or 7z set, when they are all named one way and no place is taken twice. */
function placesIn(set: ArchiveSet): ArchivePart[] | undefined {
  if (set.random) return undefined;
  const parts = archivePartsOf(set.files).filter(p => p !== null);
  const naming = parts[0]?.naming;
  return (naming === 'part.rar' || naming === 'rar' || naming === '7z')
    && parts.length === set.files.length && parts.every(p => p.naming === naming)
    && new Set(parts.map(p => p.order)).size === parts.length ? parts : undefined;
}

/** Whether the files are one RAR or 7z set by their names: a lone `.7z`, or a set named one way, an old-style one with
 *  its `.rar`. */
function isOneSet(set: ArchiveSet): boolean {
  if (!set.random && set.files.length === 1 && nameOf(set.files[0]).endsWith('.7z')) return true;
  const places = placesIn(set);
  return places !== undefined && (places[0].naming !== 'rar' || places.some(p => p.order === 0));
}

/** The size of a set's largest volume: any but its last has about that. */
const volumeSize = (set: ArchiveSet): number => set.files.reduce((most, f) => Math.max(most, postedBytes([f])), -Infinity);

/** The sets' volumes by how they are named and their place, each place's smallest first. */
type VolumesAt = Map<string, { set: ArchiveSet; size: number }[]>;
function volumesAt(sets: ArchiveSet[]): VolumesAt {
  const at: VolumesAt = new Map();
  for (const set of sets) {
    for (const [i, { naming, order }] of (placesIn(set) ?? []).entries()) {
      const volume = { set, size: postedBytes([set.files[i]]) };
      const there = at.get(`${naming} ${order}`);
      if (there) there.push(volume); else at.set(`${naming} ${order}`, [volume]);
    }
  }
  for (const there of at.values()) there.sort((a, b) => a.size - b.size);
  return at;
}

/** Whether another set has the volume at `place`, missing from this one: a set listed under two names. Both are named
 *  one way, and the volume there is half to twice the size of the set's largest. */
function otherHasVolume(volumes: VolumesAt, set: ArchiveSet, naming: PartNaming, place: number): boolean {
  const there = volumes.get(`${naming} ${place}`) ?? [];
  const largest = volumeSize(set);
  let low = 0, high = there.length; // the first that is half the size or more
  while (low < high) {
    const middle = (low + high) >> 1;
    if (there[middle].size * 2 < largest) low = middle + 1; else high = middle;
  }
  // A set has one volume at a place, so this one's own is at most one of the first two.
  return there.slice(low, low + 2).some(v => v.set !== set && v.size <= largest * 2);
}

/**
 * The name of the lowest volume the NZB leaves out of a RAR set: a place with none between the set's first (`.rar`, or
 * `.part1.rar`) and the highest one listed. Volumes missing after that one can't be seen. One volume alone says nothing
 * of a set. A `.sNN` is not looked at: past `.r99` it is a volume, but a season's name (`Show.S01`) ends so too. Nor does
 * a set that goes from `.rar` to `.r01` lack its `.r00`: the poster can have numbered it so, and AltMount counts no gap.
 * Nor one whose missing volume is in another of the sets the video can be in, whose `volumes` these are (`otherHasVolume`).
 */
function missingVolume(set: ArchiveSet, volumesOfSets: VolumesAt): string | undefined {
  const places = placesIn(set);
  if (!places || places[0].naming === '7z') return undefined;
  const volumes = places.map((p, i) => ({ name: extractFilename(set.files[i].subject), order: p.order, naming: p.naming }))
    .filter(v => !/\.s\d{2}$/i.test(v.name)).sort((a, b) => a.order - b.order);
  if (volumes.length < 2) return undefined;
  const oldStyle = volumes[0].naming === 'rar';
  const first = oldStyle ? 0 : Math.min(1, volumes[0].order); // some number their parts from 0
  const skipped = oldStyle && volumes[0].order === 0 && volumes[1].order === 2 ? 1 : 0;
  const placeOf = (i: number) => first + i + (i > 0 ? skipped : 0);
  const gap = volumes.findIndex((v, i) => v.order !== placeOf(i));
  if (gap < 0 || otherHasVolume(volumesOfSets, set, volumes[0].naming, placeOf(gap))) return undefined;
  return volumeNameLike(volumes[Math.max(0, gap - 1)].name, volumes[0].naming, placeOf(gap));
}

/** The size from which one of the NZB's other files can be a volume of a set under another name: any, when a subject quotes
 *  none; else the largest one's that is no par2 or video. A set's largest volume may be twice that. */
function largestUnknown(others: NzbFile[]): number {
  return others.reduce((most, f) => {
    if (quotedFilename(f.subject) === undefined) return Infinity;
    return ['.par2', ...VIDEO_EXTENSIONS].some(ext => nameOf(f).endsWith(ext)) ? most : Math.max(most, postedBytes([f]));
  }, -Infinity);
}

/** The hole in the volumes of the archive set the video is in, or the volumes left out of it. Any volume's counts: which
 *  ones hold the video is not known. */
export function holeInArchive(archiveFiles: NzbFile[], files: NzbFile[], episodePattern?: string) {
  const archives = new Set(archiveFiles);
  const others = files.filter(f => !archives.has(f) || quotedFilename(f.subject) === undefined);
  const unknownSize = largestUnknown(others);
  const sets = archiveSets(archiveFiles);
  const choices: Choice[] = sets.map(s => ({ files: s.files, names: s.files.map(nameOf), judged: isOneSet(s) }));
  // In a pack with a set an episode, another episode's set holds none of this one's volumes.
  const wanted = new Set(choicesFor(choices, episodePattern));
  const volumes = volumesAt(sets.filter((_, i) => wanted.has(choices[i])));
  for (const [i, set] of sets.entries()) {
    if (unknownSize * 2 < volumeSize(set)) choices[i].missingVolume = missingVolume(set, volumes);
  }
  return holeInEvery(choices, files, episodePattern);
}
