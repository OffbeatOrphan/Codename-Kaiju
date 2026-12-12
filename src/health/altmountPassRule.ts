/**
 * What the health check passes.
 *
 * AltMount is Codename: Kaiju's one Backend, and the health check passes a Source
 * only when AltMount is shown to stream it: plain video, stored RAR5 (in
 * volume order, hash-named, or put in order by Unscramble at play time), a
 * stored RAR4 set whose parts are properly named and stored 7z (also one whose header is encrypted, when the
 * NZB's own password opened it).
 * Everything else is blocked, each case with its own message. Nothing that was
 * not seen to play passes: "proven only".
 */

import type { ArchiveInfo } from '../archive/index.js';
import { hasVideoContent } from '../archive/index.js';
import { VIDEO_EXTENSIONS, type ArchiveRelease } from './fileClassifier.js';
import type { PasswordSource } from './types.js';

/** The NZB's archive files, as the health check names them: the part whose header it read, and every archive file. */
export interface ArchiveNames {
  checked: string;
  parts: string[];
}

const PART_RAR = /^(.+)\.part\d+\.rar$/;
const OLD_STYLE_PART = /^(.+)\.r\d{2,3}$/;

/**
 * True when the archive files are one RAR set properly named: every one `name.partNN.rar` (any number of
 * digits), or one `name.rar` with the rest `name.rNN`, or a single `name.rar`. Case does not count. A set past `.r99`
 * goes on as `name.sNN`, which no probe covered: unproven, so not properly named here.
 */
function properlyNamedRarSet(parts: string[]): boolean {
  const names = parts.map(p => p.toLowerCase());
  const partStems = names.map(n => PART_RAR.exec(n)?.[1]);
  if (partStems.every(Boolean)) return new Set(partStems).size === 1;
  const first = names.filter(n => n.endsWith('.rar'));
  if (first.length !== 1) return false;
  const stem = first[0].slice(0, -'.rar'.length);
  return names.every(n => n === first[0] || OLD_STYLE_PART.exec(n)?.[1] === stem);
}

/** A video file's name followed by a piece number: `Movie.mkv.001`. */
function isPlainPiece(name: string): boolean {
  const video = /^(.+)\.\d+$/.exec(name.toLowerCase())?.[1];
  return !!video && VIDEO_EXTENSIONS.some(ext => video.endsWith(ext));
}

/**
 * Why the encrypted archive can't be streamed, or null when it can: AltMount v0.4.0 streamed stored 7z with an
 * encrypted header, taking the password from the NZB itself. So a 7z passes on when its header
 * was opened and its checksum matched with the password of the NZB's own metadata; the other rules still apply
 * (stored, a video). Every other encrypted archive was not seen to play.
 */
function whyEncryptedCannotStream(info: ArchiveInfo, passwordFrom?: PasswordSource): string | null {
  if (!passwordFrom) return 'Encrypted archive (no password)';
  if (passwordFrom === 'url') return 'Encrypted archive (password only in the NZB URL)';
  if (info.format === '7z' && info.passwordProven) return null;
  return 'Encrypted archive (password in NZB)';
}

/**
 * Why AltMount can't stream this archive, or null when it can. `info` is the
 * archive inspection (null when no provider could read the header); `names`
 * the NZB's archive files; `release` the release they are; `passwordFrom` where the NZB's password was found, if
 * it has one.
 */
export function whyAltMountCannotStream(info: ArchiveInfo | null, names: ArchiveNames, release: ArchiveRelease, passwordFrom?: PasswordSource): string | null {
  if (!info) return 'Archive header unreadable';
  if (info.encrypted) {
    const whyEncrypted = whyEncryptedCannotStream(info, passwordFrom);
    if (whyEncrypted) return whyEncrypted;
  }
  if (info.hasNestedArchive) return 'Nested archive';
  if (info.format === 'zip') return 'ZIP archive';
  // AltMount v0.4.0 streams a stored RAR4 set named `.partNN.rar` and one named `.rar` + `.rNN`, and refuses a Scrambled one ("all files failed validation"); Unscramble reads RAR5 only.
  if (info.format === 'rar4' && !properlyNamedRarSet(names.parts)) return 'RAR4 archive';
  // AltMount v0.4.0 refused a video cut into `.mkv.001`, `.002` ... at once ("no files with allowed extensions found").
  if (info.format === 'unknown' && isPlainPiece(names.checked)) return 'Video cut into plain pieces: AltMount refuses them';
  if (info.format === 'unknown' || info.files.length === 0) return 'Archive header unreadable';
  // AltMount: "Only uncompressed files are supported".
  if (info.compression !== 'stored') return 'Compressed archive';
  if (!hasVideoContent(info, release)) return 'No video files in archive';
  return null;
}

/*
 * AltMount v0.4.0's Stremio episode matcher (`stremioEpisodeSelector.matches`,
 * internal/api/nzb_stremio_handlers.go), ported to say whether AltMount can pick
 * the asked episode's file out of a pack. It reads an explicit SxxEyy marker or
 * NxNN; with neither, a season token plus an episode token. A name that gives the
 * episode as SSEE / SSEEE with no E (`The.Wire.S0407...mkv`) is read as season 40
 * with no episode, so the file is never served. Reported upstream as kipsilabs/altmount#1096: this refusal is lifted only
 * when a later AltMount is seen reading SSEE: what AltMount streams changes only
 * on evidence.
 */
const SEASON_EPISODE = /s0*(\d{1,2})((?:[ ._-]*e0*\d{1,3})+)/gi;
const EPISODE_ONLY = /e0*(\d{1,3})/gi;
const X_EPISODE = /(?:^|[^0-9])0*(\d{1,2})x0*(\d{1,3})(?:[^0-9]|$)/gi;
const SEASON_CONTEXT = /\b(?:season|series|s)[ ._-]*0*(\d{1,2})/gi;
const EPISODE_CONTEXT = /\b(?:episode|ep|e)[ ._-]*0*(\d{1,3})/gi;

/** True when AltMount v0.4.0's matcher picks this file name for season `season`, episode `episode`. */
export function altMountReadsEpisode(name: string, season: number, episode: number): boolean {
  let explicit = false;
  for (const m of name.matchAll(SEASON_EPISODE)) {
    explicit = true;
    if (Number(m[1]) !== season) continue;
    if ([...m[2].matchAll(EPISODE_ONLY)].some(e => Number(e[1]) === episode)) return true;
  }
  for (const m of name.matchAll(X_EPISODE)) {
    explicit = true;
    if (Number(m[1]) === season && Number(m[2]) === episode) return true;
  }
  // An explicit marker is trusted alone, as AltMount does.
  if (explicit) return false;
  if (![...name.matchAll(SEASON_CONTEXT)].some(m => Number(m[1]) === season)) return false;
  return [...name.matchAll(EPISODE_CONTEXT)].some(m => Number(m[1]) === episode);
}

/** True when the name gives the episode as SSEE or SSEEE: `S0407`, `S01071`, with no E. */
function namesEpisodeWithoutE(name: string, season: number, episode: number): boolean {
  const s = String(season).padStart(2, '0');
  const ee = String(episode).padStart(2, '0');
  const eee = String(episode).padStart(3, '0');
  return new RegExp(`(?:^|[^a-z0-9])s${s}(?:${ee}|${eee})(?![0-9])`, 'i').test(name);
}

/**
 * Why AltMount v0.4.0 can't play the asked episode out of this pack of loose
 * videos (`names`: its video files' names, from the NZB's subjects), or null.
 * Refused only when a file names the episode as SSEE / SSEEE and none names it
 * in a form AltMount's matcher reads. A single video file is not a pack and
 * is left as it was.
 */
export function whyAltMountCannotFindEpisode(names: string[], season: number, episode: number): string | null {
  if (names.length < 2) return null;
  const withoutE = names.find(n => namesEpisodeWithoutE(n, season, episode));
  if (!withoutE || names.some(n => altMountReadsEpisode(n, season, episode))) return null;
  return `Episode file named with no E (${withoutE}): AltMount v0.4.0 cannot pick it out of the pack`;
}

/** The name with every SSEE / SSEEE token of `season` written SxxEyy: `S0407` → `S04E07`, `S01071` → `S01E71`. */
function withE(name: string, season: number): string {
  const s = String(season).padStart(2, '0');
  return name.replace(new RegExp(`(^|[^a-z0-9])s${s}(\\d{2,3})(?![0-9])`, 'gi'),
    (_, before: string, ep: string) => `${before}S${s}E${String(Number(ep)).padStart(2, '0')}`);
}

/**
 * The names a pack's loose videos go up to AltMount with: when AltMount
 * v0.4.0 can't find the asked episode in them because they name it only as SSEE / SSEEE (`whyAltMountCannotFindEpisode`),
 * every SSEE / SSEEE token of the asked season is written SxxEyy, and its matcher then reads them; otherwise the names
 * as they are. The Backend uploads the NZB with these names in its subjects (`renameEpisodeFiles`), and the health
 * check judges and samples the pack by them. Lifted with the block when a later AltMount reads SSEE.
 */
export function altMountEpisodeNames(names: string[], season: number, episode: number): string[] {
  if (!whyAltMountCannotFindEpisode(names, season, episode)) return names;
  return names.map(n => withE(n, season));
}

const two = (n: number) => String(n).padStart(2, '0');

/** The episodes ([season, episode]) a file name gives in a form AltMount v0.4.0's matcher reads: SxxEyy (with its
 *  chained episodes, S01E01E02) and NxNN. */
function episodesAltMountReads(name: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of name.matchAll(SEASON_EPISODE)) for (const e of m[2].matchAll(EPISODE_ONLY)) out.push([Number(m[1]), Number(e[1])]);
  for (const m of name.matchAll(X_EPISODE)) out.push([Number(m[1]), Number(m[2])]);
  return out;
}

/** A folder that holds extras, not episodes: `Extras/...`, `Featurettes/...`. */
const EXTRAS_FOLDER = /^(?:extras?|bonus|featurettes?|trailers?|deleted[ ._-]scenes|behind[ ._-]the[ ._-]scenes)$/i;
/** A file named as an opening or ending without credits: `NCOP`, `NCED2`, `NC OP`, `Creditless`. */
const EXTRA_MARK = /(?:^|[^a-z0-9])(?:nc[ ._-]?(?:op|ed)\d*|creditless)(?![a-z])/i;

/** True when the video file (its path in the release) is named as an extra: marked NCOP / NCED / Creditless, or
 *  in an extras folder, and naming no episode AltMount's matcher reads. */
function isExtra(path: string): boolean {
  if (episodesAltMountReads(path).length > 0) return false;
  const parts = path.split(/[\\/]/);
  const name = parts.pop()!;
  return EXTRA_MARK.test(name) || parts.some(folder => EXTRAS_FOLDER.test(folder));
}

/**
 * Which rule refused a release for an episode: a pack of two or more videos naming other episodes of the season,
 * a single video naming other episodes, or videos that are all extras. The log tells the rules apart
 * by it.
 */
export type LackedBy = 'pack-of-other-episodes' | 'file-of-other-episodes' | 'extras';

/**
 * Why the asked episode is not in this release (`names`: its video files, loose in the NZB or inside its
 * archive when the list read is the whole release's, `listsWholeRelease`), and which rule says so, or null: AltMount would import it and its matcher find no file for the episode.
 * Refused only on clear evidence:
 * - its files, even a single one, name episodes of the asked season in a form AltMount reads (SxxEyy, NxNN) and none
 *   is the asked one: a pack of S01E01 to S01E08 for S01E71 of another show of the same name; a season with one file
 *   `S01E01-E10` (AltMount reads E01 and E10) for S01E04;
 * - every one is an extra (`isExtra`): a season of only `Extras/... NCED` and `... NCOP` for S01E41.
 * Files with no episode marker that are not extras (obfuscated names), or naming only other seasons, pass as before.
 */
export function whyReleaseLacksEpisode(names: string[], season: number, episode: number): { reason: string; by: LackedBy } | null {
  if (names.length === 0 || names.some(n => altMountReadsEpisode(n, season, episode))) return null;
  const one = names.length === 1;
  const lacks = `No file of the pack is S${two(season)}E${two(episode)}`;
  if (names.every(isExtra)) {
    const all = one ? 'its one video is an extra' : `its ${names.length} videos are all extras`;
    return { reason: `${lacks}: ${all} (${names.join(', ')})`, by: 'extras' };
  }
  const named = names.flatMap(episodesAltMountReads).filter(([s]) => s === season).map(([, e]) => e);
  if (named.length === 0) return null;
  const sorted = [...new Set(named)].sort((a, b) => a - b);
  const span = sorted.length === 1 ? `S${two(season)}E${two(sorted[0])}` : `S${two(season)}E${two(sorted[0])} to S${two(season)}E${two(sorted.at(-1)!)}`;
  return one
    ? { reason: `${lacks}: its file names ${span}`, by: 'file-of-other-episodes' }
    : { reason: `${lacks}: its files name ${span}`, by: 'pack-of-other-episodes' };
}

/** The video files inside an archive, as its header lists them. */
export function archiveVideos(info: ArchiveInfo | null): ArchiveInfo['files'] {
  return (info?.files ?? []).filter(f => VIDEO_EXTENSIONS.some(ext => f.name.toLowerCase().endsWith(ext)));
}

/** Their paths, for `whyReleaseLacksEpisode`. */
export function archiveVideoNames(info: ArchiveInfo | null): string[] {
  return archiveVideos(info).map(f => f.name);
}
