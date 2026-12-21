/**
 * File Classifier
 *
 * Classifies files from NZB subject lines as video, archive, or other.
 * Handles filename extraction from various subject line formats,
 * video extension detection, and compressed archive recognition
 * (including multi-part RAR, 7z, ZIP, and obfuscated filenames).
 */

/** The file name a subject quotes; undefined without one (empty quotes `""`, or a quote cut off). */
export function quotedFilename(subject: string): string | undefined {
  const quoted = subject.match(/"([^"]+)"/)?.[1];
  return quoted?.trim() ? quoted : undefined;
}

// A subject comes from whoever posted the file and is read as the stream list opens, so each pattern below reads it once:
// one that starts anywhere would read a long run of "[" or spaces again from each of its characters.

/** A bracket's content that ends in a known file extension: from the first "[" after the "]" before it. */
const BRACKETED_FILE = /(?:^|\])[^[\]]*\[([^\]]+\.(?:mkv|mp4|avi|m4v|ts|m2ts|wmv|webm|mov|mpg|mpeg|rar|r\d{2,}|zip|7z))\]/i;
/** The same for a RAR set's part past .r99, before its count and empty quotes. */
const BRACKETED_SNN = /(?:^|\])[^[\]]*\[([^\]]+\.s\d{2})\]\s*-\s*\[\d+\/\d+\]\s*-\s*""/i;
/** The ends of a subject, from the first of the spaces before them. */
const YENC_COUNT_AT_END = /(?<!\s)\s+yEnc\s*\(\d+\/\d+\)$/i;
const COUNT_AT_END = /(?<!\s)\s*\(\d+\/\d+\)$/;

/**
 * Extract filename from NZB subject line
 * Handles formats like:
 *   [1/50] - "Movie.2024.mkv" yEnc (1/245)
 *   Movie.2024.mkv.part001.rar (1/96)
 */
export function extractFilename(subject: string): string {
  // Try to extract filename from quotes first
  const quoted = quotedFilename(subject);
  if (quoted !== undefined) return quoted;

  // Try to extract a filename with a known extension from square brackets
  // Handles patterns like: [Group]-[Filename.mkv]-[1/15] - "" yEnc
  const bracketMatch = subject.match(BRACKETED_FILE);
  if (bracketMatch) {
    return bracketMatch[1];
  }
  // A RAR set's part past .r99 (.s00, .s01 ...), only where nothing else names the file, [name.s00]-[6/13] - "":
  // a bracket can also hold the release's season ([Show.S01]).
  const sNN = subject.match(BRACKETED_SNN);
  if (sNN) {
    return sNN[1];
  }

  // No quotes or brackets - clean up the subject line
  // Remove leading brackets like [01/47] and trailing segment info like (1/96)
  let cleaned = subject
    .replace(/^\s*\[\d+\/\d+\]\s*-?\s*/i, '')  // Remove [01/47] - prefix
    .replace(YENC_COUNT_AT_END, '')            // Remove yEnc (1/96) suffix
    .replace(COUNT_AT_END, '')                 // Remove (1/96) suffix
    .trim();

  return cleaned;
}

/** Supported video container extensions (shared across health check and archive inspection). */
export const VIDEO_EXTENSIONS = ['.mkv', '.mp4', '.avi', '.m4v', '.ts', '.m2ts', '.wmv', '.webm', '.mov', '.mpg', '.mpeg'];

const hasVideoExtension = (name: string): boolean => VIDEO_EXTENSIONS.some(ext => name.toLowerCase().endsWith(ext));
const samplesIn = (name: string): number => name.toLowerCase().split('sample').length - 1;
const namesSample = (name: string): boolean => samplesIn(name) > 0;
const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The whole word "sample", as AltMount v0.4.0 matches it (`sampleProofPattern`): not "samples" or "samplemovie". */
const SAMPLE_WORD = /(^|[^a-z0-9])sample([^a-z0-9]|$)/i;
/** AltMount v0.4.0 drops a file with that word in its name up to this size (`isSampleOrProof`). */
const ALTMOUNT_SAMPLE_BYTES = 200 * 1024 * 1024;
/** The NZB counts a file's bytes as posted, a few percent more than the file has. */
const POSTED = 1.05;
/** A video named as a sample is a clip when something else in the release is more than this many times its size. */
const CLIP_PART = 3;
/** A file name's episode: S01E05, S0105, 1x05. */
const EPISODE_MARK = /(?:^|[^a-z0-9])(s\d{1,2}e?\d{2,3}|\d{1,2}x\d{2,3})(?![0-9])/i;
const episodeMark = (name: string): string | undefined => EPISODE_MARK.exec(name)?.[1].toLowerCase().replace(/(?<=s\d{2})e/, '');

const altMountKeeps = (name: string, bytes: number): boolean =>
  !SAMPLE_WORD.test(baseName(name)) || bytes > ALTMOUNT_SAMPLE_BYTES;

/**
 * The video a Source plays, by its name: a video file and, for an episode (`episodePattern`, the episode
 * selector AltMount is sent), the episode's own file. Its length is the one compared with the title's.
 */
export function isWantedVideo(name: string, episodePattern?: string): boolean {
  return isVideoFile(name) && (!episodePattern || new RegExp(episodePattern, 'i').test(name));
}

/**
 * Check if a file is a video file based on its name alone: one named as a sample is not
 * (`videoFilesOf` tells a film or episode with "Sample" in its own title from a clip).
 */
export function isVideoFile(subject: string): boolean {
  const filename = extractFilename(subject);
  return hasVideoExtension(filename) && !namesSample(filename);
}

/** A file named "sample" more often than its release is the release's clip: `The.Sample.2026-sample.mkv`. */
const ownTitle = (path: string, releaseName: string): boolean => samplesIn(baseName(path)) <= samplesIn(releaseName);

/**
 * The NZB's loose video files, without the samples. One with "sample" in its name counts only as a film or episode of
 * that title: the release is named so too, or it is an episode of a pack that no other video there names. It must
 * also be no small clip beside the rest of the release, and one AltMount keeps.
 */
export function videoFilesOf<T extends { subject: string; segments: Array<{ bytes: number }> }>(files: T[], releaseName = ''): T[] {
  const nameOf = (f: T) => extractFilename(f.subject);
  const videos = files.filter(f => hasVideoExtension(nameOf(f)));
  const plain = videos.filter(f => !namesSample(nameOf(f)));
  if (plain.length === videos.length) return videos;
  const marks = new Set(plain.map(f => episodeMark(nameOf(f))).filter(Boolean));
  const ownEpisode = (name: string) => marks.size > 0 && !!episodeMark(name) && !marks.has(episodeMark(name));
  const titled = videos.filter(f => namesSample(nameOf(f)) && (namesSample(releaseName) ? ownTitle(nameOf(f), releaseName) : ownEpisode(nameOf(f))));
  if (titled.length === 0) return plain;
  const largest = files.reduce((most, f) => Math.max(most, postedBytes([f])), postedBytes(files.filter(f => isCompressedArchive(f.subject))));
  const kept = new Set(titled.filter(f => postedBytes([f]) * CLIP_PART >= largest && altMountKeeps(nameOf(f), postedBytes([f]) / POSTED)));
  return videos.filter(f => !namesSample(nameOf(f)) || kept.has(f));
}

/** The files' bytes by the NZB's count. */
export function postedBytes(files: Array<{ segments: Array<{ bytes: number }> }>): number {
  return files.reduce((sum, f) => sum + f.segments.reduce((s, seg) => s + seg.bytes, 0), 0);
}

/**
 * The video to play of those AltMount offers, by their names alone: the first that is no sample. In a release with
 * "Sample" in its own name, the first not named so more often than the release, nor, with a choice left, starting or
 * ending in the word. Only the whole word counts, as for AltMount; with nothing else offered, the first.
 */
export function videoOverSample(offered: string[], releaseName: string): string | undefined {
  const words = (name: string) => name.split(/[^a-z0-9]+/i).filter(w => w.toLowerCase() === 'sample').length;
  const orAll = (some: string[], all: string[]) => (some.length > 0 ? some : all);
  const named = orAll(offered.filter(p => words(baseName(p)) <= words(releaseName)), offered);
  return orAll(named.filter(p => !/^sample[^a-z0-9]|[^a-z0-9]sample\.[^.]+$/i.test(baseName(p))), named)[0];
}

/** The release an archive is from: its name, and the archive files' bytes by the NZB's count. */
export interface ArchiveRelease { name?: string; bytes: number }

/**
 * The videos an archive lists, without the samples. One with "sample" in its name counts when the release is named so too
 * and AltMount keeps it; the 7z parser gives no sizes, so there the archive's own size stands in.
 */
export function videosInArchive<T extends { name: string; size: number }>(listed: T[], release: ArchiveRelease): T[] {
  return listed.filter(f => hasVideoExtension(f.name)
    && (!namesSample(f.name) || (ownTitle(f.name, release.name ?? '') && altMountKeeps(f.name, f.size || release.bytes / POSTED))));
}

/** The container type a video file's name gives: its extension uppercased (e.g. 'MKV', 'MP4'), undefined with none. */
export function containerTypeOf(name: string | undefined): string | undefined {
  return VIDEO_EXTENSIONS.find(ext => name?.toLowerCase().endsWith(ext))?.slice(1).toUpperCase();
}

/** A random (lower-cased) file name's stem, hex or alphanumeric. */
export const RANDOM_STEM = '[a-z0-9]{16,}';
const RANDOM_ARCHIVE = new RegExp(`^${RANDOM_STEM}(?:\\.\\d+)?$`);

/**
 * Check if a file is a compressed archive
 * Excludes .par2 parity files, .nfo info files, and .sfv checksum files
 */
export function isCompressedArchive(subject: string): boolean {
  const filename = extractFilename(subject).toLowerCase();

  // Exclude common non-archive files
  if (filename.endsWith('.par2') || filename.endsWith('.nfo') || filename.endsWith('.sfv') ||
      filename.endsWith('.txt') || filename.endsWith('.srt') || filename.endsWith('.idx') || filename.endsWith('.sub')) {
    return false;
  }

  // Check for single-file archive extensions
  const archiveExtensions = ['.rar', '.zip', '.7z', '.tar', '.gz', '.bz2'];
  if (archiveExtensions.some(ext => filename.endsWith(ext))) {
    return true;
  }

  // Check for multi-part RAR files: .r00, .r01, .r02, etc., and past .r99 .s00, .s01 ... (so the pass rule sees every
  // part of such a set)
  if (/\.r\d{2,3}$/.test(filename) || /\.s\d{2}$/.test(filename)) {
    return true;
  }

  // Check for multi-part 7z files: .7z.001, .7z.002, etc.
  if (/\.7z\.\d{3}$/.test(filename)) {
    return true;
  }

  // Check for multi-part zip files: .zip.001, .zip.002, etc.
  if (/\.zip\.\d{3}$/.test(filename)) {
    return true;
  }

  // Check for .partXX.rar pattern
  if (/\.part\d+\.rar$/.test(filename)) {
    return true;
  }

  // Check for generic split files: .001, .002, etc. (any base name), and the
  // two-digit names of a Scrambled RAR set (.10, .11; Unscramble)
  if (/\.\d{2,3}$/.test(filename)) {
    return true;
  }

  // Obfuscated hash filenames with a numeric extension or none
  if (RANDOM_ARCHIVE.test(filename)) {
    return true;
  }

  return false;
}
