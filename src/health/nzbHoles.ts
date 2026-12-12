/**
 * NZB holes: an article the NZB leaves out of a file the video needs. The Health check samples only articles
 * the NZB lists, so it cannot see one that is not listed; AltMount then refuses the Source, or fills the gap.
 *
 * A hole is a number missing between 1 and the highest one listed for that file. Never the subject's count
 * (`yEnc (1/293)`) nor the post's (`[25/51]`): posters write wrong ones, and such Sources play.
 *
 * The dead mark it leads to is for good, so whatever cannot be judged has no hole:
 * - a file with a number under 1 (numbers from 0, or a segment without one), with a number twice, or named more than once
 *   in the NZB;
 * - an archive whose names do not say it is one RAR or 7z set (`isOneSet`): number-named and random names, where a par2
 *   file can be among them, and two archives of one stem (`film.rar` beside `film.part01.rar`);
 * - an NZB with several videos or archive sets, unless each one the video can come from has a hole (`choicesFor`);
 * - a video or an archive beside other files half its size or more (not par2): the video can be in those.
 */

import type { NzbFile } from './types.js';
import { extractFilename, postedBytes } from './fileClassifier.js';
import { archivePartOf, archiveSets, type ArchiveSet } from './archiveGrouper.js';

/** An article the NZB leaves out: its number, and the file's name. */
export interface NzbHole { article: number; file: string }

const nameOf = (file: NzbFile): string => extractFilename(file.subject).toLowerCase();

/** The lowest article number the NZB leaves out of a file; undefined with none, or when its numbers can't be judged. */
function leftOut(file: NzbFile): number | undefined {
  const numbers = file.segments.map(s => s.number).sort((a, b) => a - b);
  if (numbers.some((n, i) => n < 1 || n === numbers[i - 1])) return undefined;
  const at = numbers.findIndex((n, i) => n !== i + 1);
  return at < 0 ? undefined : at + 1;
}

/** One way the NZB can hold the video: a video file, or an archive set's volumes. `names` tell its
 *  episode; `judged`: its names say what it is. */
interface Choice { files: NzbFile[]; names: string[]; judged: boolean }

/** A name that gives one episode alone, as SxxEyy: not a range or a chain (`S05E12-E14`, `S05E12E13`, `S05E12-14`). */
const ONE_EPISODE = /(?<![a-z0-9])s\d{1,2}[ ._-]?e\d{1,3}(?!\d)(?![^a-z0-9]*(?:to|and)?[^a-z0-9]*e\d)(?![ ._]?-[ ._]?\d{1,3}(?!\d))/gi;

/**
 * The choices the asked episode's video can come from: those named for it, when each other one is named for one other
 * episode (a pack with a file or a set an episode). Else every one: a name that says less can be the episode's own, and
 * the one named for it an extra.
 */
function choicesFor(all: Choice[], episodePattern?: string): Choice[] {
  if (!episodePattern) return all;
  const asked = new RegExp(episodePattern, 'i');
  const wanted = all.filter(c => c.names.some(n => asked.test(n)));
  const others = all.filter(c => !wanted.includes(c));
  const anotherEpisodes = (c: Choice) => c.names.every(n => n.match(ONE_EPISODE)?.length === 1);
  return wanted.length > 0 && others.every(anotherEpisodes) ? wanted : all;
}

/** The hole with the lowest number (one at a volume's start is the worst) when every choice of the asked episode's has one.
 *  `episodeOnly`: the NZB has other choices, for other episodes. */
function holeInEvery(all: Choice[], files: NzbFile[], episodePattern?: string): (NzbHole & { episodeOnly: boolean }) | undefined {
  const choices = choicesFor(all, episodePattern);
  const unknown = files.filter(f => !all.some(c => c.files.includes(f)) && !nameOf(f).endsWith('.par2'));
  if (postedBytes(unknown) * 2 >= postedBytes(choices.flatMap(c => c.files))) return undefined;
  const named = new Map<string, number>();
  for (const f of files) named.set(nameOf(f), (named.get(nameOf(f)) ?? 0) + 1);
  const holes = choices.map(choice => (choice.judged ? choice.files : []).flatMap(f => {
    const article = named.get(nameOf(f)) === 1 ? leftOut(f) : undefined;
    return article === undefined ? [] : [{ article, file: extractFilename(f.subject) }];
  }));
  if (holes.length === 0 || holes.some(h => h.length === 0)) return undefined;
  return { ...holes.flat().reduce((a, b) => (b.article < a.article ? b : a)), episodeOnly: choices.length < all.length };
}

/** The hole in the NZB's plain video. `names`: the names AltMount gets the files by, where the episode is read. */
export function holeInVideo(videoFiles: NzbFile[], names: string[], files: NzbFile[], episodePattern?: string) {
  return holeInEvery(videoFiles.map((f, i) => ({ files: [f], names: [names[i]], judged: true })), files, episodePattern);
}

/** Whether the files are one RAR or 7z set by their names: all named one way, no place in it taken twice, and an
 *  old-style set with its `.rar`. */
function isOneSet(set: ArchiveSet): boolean {
  if (set.random) return false;
  if (set.files.length === 1 && nameOf(set.files[0]).endsWith('.7z')) return true;
  const parts = set.files.map(f => archivePartOf(nameOf(f)));
  const naming = parts[0]?.naming;
  return (naming === 'part.rar' || naming === 'rar' || naming === '7z')
    && parts.every(p => p?.naming === naming)
    && new Set(parts.map(p => p!.order)).size === parts.length
    && (naming !== 'rar' || parts.some(p => p!.order === 0));
}

/** The hole in the volumes of the archive set the video is in. Any volume's counts: which ones hold the video is not known. */
export function holeInArchive(archiveFiles: NzbFile[], files: NzbFile[], episodePattern?: string) {
  const sets = archiveSets(archiveFiles);
  return holeInEvery(sets.map(s => ({ files: s.files, names: s.files.map(nameOf), judged: isOneSet(s) })), files, episodePattern);
}
