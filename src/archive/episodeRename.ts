/**
 * Episode rename for AltMount.
 *
 * AltMount v0.4.0's Stremio episode matcher reads `S0407` as season 40, so a
 * season pack of loose videos that names the asked episode only as SSEE / SSEEE
 * (no E) is imported and serves nothing
 * (kipsilabs/altmount#1096). AltMount names a cleanly named loose video from its
 * NZB subject (a PAR2 name wins only when a file's subject name is obfuscated or
 * has no extension; v0.4.0's importer/parser), so before upload the pack's
 * episode files are renamed SxxEyy in their subjects (`altMountEpisodeNames`).
 *
 * As with Unscramble, only file names inside NZB subjects change:
 * the rest of the NZB text is kept byte for byte.
 */

import { extractFilename, videoFilesOf } from '../health/fileClassifier.js';
import { altMountEpisodeNames } from '../health/altmountPassRule.js';
import { applyEdits, fileTags, postedBetween, type TextEdit } from './nzbText.js';
import { xmlEscape, xmlUnescape } from './unscramble.js';

/**
 * The NZB with its loose video files' episode names written as AltMount v0.4.0
 * reads them for season `season`, episode `episode`; `renamed`: how many file
 * names changed (0: the NZB comes back as it was). The videos are the health check's (`videoFilesOf`, with the release's
 * name), so a file it judged by its new name gets that name.
 */
export function renameEpisodeFiles(nzb: string, season: number, episode: number, releaseName: string | undefined): { nzb: string; renamed: number } {
  let posted: ReturnType<typeof postedBetween> | undefined;
  const files = [...fileTags(nzb, false)].map(tag => {
    const subject = xmlUnescape(tag.rawSubject);
    return {
      start: tag.subjectStart, end: tag.subjectEnd, raw: tag.rawSubject, subject, name: extractFilename(subject),
      // The file's bytes as one. Read only when a video is named as a sample: a big NZB has tens of thousands of segments.
      get segments() {
        posted ??= postedBetween(nzb);
        return [{ bytes: posted(tag.end, tag.bodyEnd < 0 ? nzb.length : tag.bodyEnd) }];
      },
    };
  });
  const videos = videoFilesOf(files, releaseName);
  const names = altMountEpisodeNames(videos.map(v => v.name), season, episode);
  const edits: TextEdit[] = [];
  for (const [i, v] of videos.entries()) {
    if (names[i] === v.name) continue;
    const oldEscaped = xmlEscape(v.name);
    const at = v.raw.indexOf(oldEscaped);
    const subject = at >= 0
      ? v.raw.slice(0, at) + xmlEscape(names[i]) + v.raw.slice(at + oldEscaped.length)
      : xmlEscape(xmlUnescape(v.raw).replace(v.name, names[i]));
    edits.push({ start: v.start, end: v.end, replacement: subject });
  }
  return { nzb: applyEdits(nzb, edits), renamed: edits.length };
}
