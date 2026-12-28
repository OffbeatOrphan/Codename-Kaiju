/**
 * A release's name, and what its indexer says about it, become the facts a Biome's order goes by (`ReleaseFacts`). It
 * goes by the app's own reading of a name (`parseMetadata`); what that does not give is looked for here, and only
 * outside the title, so that a film called "The Hybrid" is not one. For the server alone: no page imports this.
 */

import { capReleaseName, parseMetadata, type ParsedMetadata } from '../parsers/metadataParsers.js';
import { languageCodes } from './languageCode.js';
import { BADLY_MADE_GROUPS, TRUSTED_GROUPS } from './releaseGroups.js';
import type { Color, ReleaseFacts, Service, Source } from './picks.js';

/** What the facts are read from: a search's find has all of it. */
export interface ReleaseToRead {
  title: string;
  /** The languages its indexer says are spoken in it, and those of its subtitles, in the indexer's words. */
  indexerLanguages?: readonly string[];
  indexerSubtitles?: readonly string[];
}

const wordsOf = (text: string) => [...text.matchAll(/[\p{L}\p{N}]+/gu)]
  .map((m) => ({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length }));

/** The name with its title taken out, as the app reads the title: what is left are the tags. An x stands where it was,
 *  so that a name which begins with a tag's word can be told from one where the tag follows the title. */
function withoutTitle(name: string, read: ParsedMetadata): string {
  const title = wordsOf(read.cleanTitle.replace(/ S\d+(?:E\d+(?:-E\d+)?)*$/, '')).map((w) => w.word);
  const words = wordsOf(name);
  const first = words.findIndex((_, i) => title.length > 0 && title.every((word, n) => words[i + n]?.word === word));
  return first < 0 ? name : `${name.slice(0, words[first].start)}x${name.slice(words[first + title.length - 1].end)}`;
}

/** The tags from the year or the season on, where a name has one before its resolution. A few titles lose their last
 *  words in the app's reading of them ("Rub a Dub"), and those stand before it. */
function afterYear(tags: string): string {
  const at = /(?<![a-z0-9])(?:((?:19|20)\d\d|s\d{1,3}(?:[ ._-]?e\d+)*)|\d{3,4}[pi])(?![a-z0-9])/i.exec(tags);
  return at?.[1] ? tags.slice(at.index) : tags;
}

/** A word that only a copy's tags have: its sharpness, where it comes from, how it is packed. */
const SURE_TAG = /(?<![a-z0-9])(?:\d{3,4}[pi]|4k|uhd|web-?(?:dl|rip)|blu-?ray|(?:bd|br|dvd|hd)rip|remux|hdtv|[xh][ .]?26[456]|hevc|xvid)(?![a-z0-9])/i;
/** Any tag of a copy, its sound and picture too, as a pattern's text. */
const ANY_TAG = (() => {
  const sound = String.raw`(?:aac|e?-?ac-?3|ddp?\+?|dts(?:-?(?:hd|x|es))?(?:[ .-]?h?r?ma)?|truehd|flac|opus|atmos)(?:[ .]?\d[ .]\d)?`;
  const picture = String.raw`hdr(?:10)?(?:\+|p(?:lus)?)?|dv|dovi|sdr|\d\d?[ -]?bits?|\d\d\d?fps|avc|av1|dvd`;
  return String.raw`(?:${SURE_TAG.source}|(?<![a-z0-9])(?:${sound}|${picture})(?![a-z0-9]))`;
})();
/** An episode's number, or the day of a daily show, after which its own name may stand. */
const EPISODE = /(?<![a-z0-9])(?:(?:s\d{1,3}[ ._-]?)?e(?:p|pisode)?[ ._-]?\d+|\d{1,2}x\d\d|(?:19|20)\d\d[ ._-]\d\d[ ._-]\d\d)(?![a-z0-9])/i;

/** The tags without an episode's own name: a film's from its year on, any other's from the first word that is surely a tag. */
function afterEpisodeName(late: string): string {
  if (/^(?:19|20)\d\d/.test(late) && !EPISODE.test(late)) return late;
  const at = late.search(SURE_TAG);
  return at < 0 ? '' : late.slice(at);
}

/** The app's word for a resolution as the order's; an odd height (810p) is the nearest one a person can pick. */
function sharpnessOf(resolution: string): ReleaseFacts['sharpness'] {
  if (resolution === '4k' || resolution === '1440p') return resolution;
  const lines = parseInt(resolution, 10);
  return !lines ? 'Unknown' : lines >= 1800 ? '4k' : lines >= 1000 ? '1080p' : lines >= 650 ? '720p' : 'lower';
}

function sourceOf(source: string, tags: string): Source | 'other' {
  // A "remux" of a service's file is that service's file
  if (/REMUX/.test(source)) return /\bWEB\b/i.test(tags) ? 'web' : 'remux';
  if (source === 'BluRay' || source === 'BDRip') return 'bluray';
  return source.startsWith('WEB') ? 'web' : 'other';
}

const SERVICE_TAGS: Record<string, Service> = {
  HMAX: 'hmax', NF: 'nf', ATVP: 'atvp', AMZN: 'amzn', DSNP: 'dsnp', HULU: 'hulu', PCOK: 'pcok', PMTP: 'pmtp',
};
const SERVICE_TAG = new RegExp(`(?<![a-z0-9])(?:${Object.keys(SERVICE_TAGS).join('|')})(?![a-z0-9])`, 'i');

function serviceOf(tags: string): Service | undefined {
  const tag = SERVICE_TAG.exec(tags);
  if (tag) return SERVICE_TAGS[tag[0].toUpperCase()];
  // HBO Max's name for itself in some years: also a word, so only in capitals and right before WEB
  return /(?<![A-Za-z0-9])MAX(?=[ ._-]*WEB)/.test(tags) ? 'hmax' : undefined;
}

function colorOf(visualTag: string, source: string, from: Source | 'other', tags: string): Color {
  // HLG is HDR as television sends it; the app's reading does not know it
  const hlg = /\bHLG\b/i.test(tags);
  if (/\bDV\b/.test(visualTag)) {
    // Dolby Vision named alone: a disc always has HDR under it, a service's file does not
    return hlg || visualTag.includes(',') || (from !== 'web' && /remux|bluray|bdrip|brrip/i.test(source)) ? 'dvHdr' : 'dv';
  }
  return visualTag.startsWith('HDR') || hlg ? 'hdr' : 'sdr';
}

/** What the app's reading gives for "several languages": no language by name. */
const SEVERAL = ['multi audio', 'dual audio'];
const UNNAMED = [...SEVERAL, 'multi subs'];
/** A language named for its subtitles: "NLSubs", "ESub", "NL-RetailSub", "German.Subbed", and the French and Korean
 *  words. Not "JAP sub ITA": there it stands before the subtitles' own language. */
const SUBTITLES = /\b(?:VOSTFR|SUBFRENCH|KORSUBS?|[a-z]{1,3}(?:[ ._-]?retail)?subs?|[a-z]+[ ._-](?:subs|subbed))\b/gi;

const named = (words: string): string[] => languageCodes(parseMetadata(words).languages.filter((l) => !UNNAMED.includes(l)));

/** The languages of a copy: the name's, and the indexer's where the name says none. */
function languagesOf(release: ReleaseToRead, read: ParsedMetadata, tags: string): Pick<ReleaseFacts, 'languages' | 'severalLanguages' | 'subtitles'> {
  const subtitleWords = tags.match(SUBTITLES);
  // Read again without the title and the subtitles, whose languages the app's reading counts too
  const spoken = read.languages.some((l) => !UNNAMED.includes(l)) ? named(tags.replace(SUBTITLES, ' ')) : [];
  const several = read.languages.some((l) => SEVERAL.includes(l));
  // German.DL is German and the original; the DL of WEB-DL is a download
  const german = spoken.length > 0 && /(?<!WEB[ ._-]?)\bDL\b/i.test(tags);
  const languages = spoken.length ? spoken : languageCodes(release.indexerLanguages);
  return {
    languages,
    // Also when the indexer names some: it may name the dub alone
    severalLanguages: several || german,
    subtitles: [...new Set([...(subtitleWords ? named(`x 2000 ${subtitleWords.join(' ')}`) : []), ...languageCodes(release.indexerSubtitles)])],
  };
}

/** Copies filmed or leaked before the film was for sale, as the app names their source. */
const CINEMA = ['CAM', 'TeleSync', 'TeleCine', 'SCR', 'WORKPRINT'];
/** HDCAM in two words ("HD-CAM", "HD.CAM"): the app's reading takes the HD for television. */
const HD_CAM = /\bHD[ .-]+CAM(?:[ .-]*RIP)?\b/i;
/** "DCP", the file made for cinema projectors. After a hyphen or in a bracket (a group's place) only with another tag
 *  behind it. */
const DCP = new RegExp(String.raw`(?:(?<=[ .])DCP(?![a-z0-9])|(?<![a-z0-9])DCP(?=[^a-z0-9]{1,4}${ANY_TAG}))`, 'i');
/** A Blu-ray by a word the app's reading does not know: "BD" alone, as in "DCP + BD". */
const BD = /(?<![a-z0-9])BD(?![a-z0-9])/i;
/** "DC" in capitals alone, as it is a word of titles too; none of these as the first word of the name. */
const IMAX = /(?<!^\W*)\bIMAX\b/i;
const LONGER = /(?<!^\W*)(?:\b(?:extended|director'?s?[ ._]?cut)\b)/i;
const DIRECTORS_CUT = /(?<!^\W*)\bDC\b/;
const BURNED_IN = /\bHC(?:SUBS?)?\b|\b[Kk](?:ORSUBS?|orsubs?)\b|\b[Hh](?:ARD|ard)[ ._-]?(?:SUB|sub|Sub)(?:S|s|BED|bed)?\b/;
/** "Hardcoded" with its subtitles ("Hardcoded.Dutch.Subs"), and alone, where it could be an episode's name or a group. */
const HARDCODED_SUBS = /\bhardcoded[ .-]+(?:[a-z]+[ .-]+)?sub(?:s|bed|titles?)?\b/i;
const HARDCODED = /(?<!-)\bhardcoded\b|\bhardcoded\b(?=[ .-]+[a-z0-9])/i;
/** Words that say it by themselves, wherever in the tags; "UpsUHD" is upscaled to UHD. Remastered or regraded by AI
 *  ("AI.Regraded", "AI.Reg") counts too; without the AI it is an ordinary remaster. */
const AI_ENHANCED = /\b(?:upscal(?:ed?|ing)|ups(?:uhd|fhd|hd|4k)|AI[ ._-]*(?:enhanced|remaster(?:ed|ing)?|regrad(?:ed?|ing)|reg))\b/i;
/** AI that may have done something else, which does not count: subtitles, a dub or a voice, also with up to two words
 *  between ("AI.English.Subs", "AI.Generated.Subs"), but no other tag ("AI.BluRay.German.Subbed", "AI.Dual.Audio"). */
const AI = String.raw`AI(?![ ._-]*(?:interpolat|(?:(?!${ANY_TAG}|(?:dual|multi)[ ._-]*audio)[a-z]+[ ._-]+){0,2}(?:sub|dub|voice|audio)))(?![a-z0-9])`;
/** The AI behind the word ("Remastered.AI", "Regraded.by.AI"), with more of the name after it; after a hyphen it is a group. */
const BY_AI = new RegExp(String.raw`\b(?:remaster(?:ed|ing)?|regrad(?:ed?|ing))(?:[ ._-]+by)?[ .]+${AI}(?=[^a-z0-9]+[a-z0-9])`, 'i');
/** "AI" or "UPS" alone is a word of titles, episodes and groups too. It is a tag right behind another tag with more of
 *  the name after it ("2160p.AI.x265", "x265.AI-GROUP"), after a hyphen or a bracket (a group's place) or the year only
 *  between two tags, and last in the name only at "4K" ("4K-Ai"). */
const LONE_UPSCALE = (() => {
  const word = String.raw`(?:${AI}|UPS(?![a-z0-9]))`;
  return new RegExp([
    String.raw`${ANY_TAG}[ .]+${word}(?=[^a-z0-9]+[a-z0-9])`,
    String.raw`(?:${ANY_TAG}|^(?:19|20)\d\d)[^a-z0-9]{1,4}${word}[^a-z0-9]{1,4}${ANY_TAG}`,
    String.raw`(?<![a-z0-9])4k[ .-]${word}$`,
  ].join('|'), 'i');
})();

/** Words that people who post a copy again put behind its name. */
const POSTED_AGAIN = /(?:-(?:AsRequested|AlternativeToRequested|Obfuscated|Scrambled|xpost|postbot|NZBGeek|WhiteRev|BUYMORE|Chamele0n|GEROV|Z0iDS3N|Rakuv\w*|\d))+$/i;
/** The name up to its group: without what follows a video file's ending, and without those words. */
const upToGroup = (name: string): string => name.replace(/\.(?:mkv|mp4|avi)(?![a-z0-9]).*$/i, '').replace(/[\s.-]+$/, '').replace(POSTED_AGAIN, '');

/** Whether a copy is by one of these groups: as the app reads the group, or by the end of the name, for the groups that
 *  reading cuts short or misses ("D-Z0N3", "YTS.MX", "DTS-WiKi") and for copies posted again. */
function byOneOf(groups: readonly string[]): (name: string, group: string) => boolean {
  const known = new Set(groups.map((g) => g.toLowerCase()));
  const last = new RegExp(`- ?(?:${groups.map((g) => g.replace('.', '[. ]')).join('|')})$`, 'i');
  return (name, group) => known.has(group.toLowerCase()) || last.test(upToGroup(name));
}
const isTrusted = byOneOf(TRUSTED_GROUPS);
const isBadlyMade = byOneOf(BADLY_MADE_GROUPS);

/** Whether a copy is a DCP and not also from a Blu-ray. The app's reading stops at "DCP", so what else the name says of
 *  its source is read without it. `late`: the tags after the title; `sure`: those without an episode's name and the end. */
function isCinemaFile(late: string, sure: string): boolean {
  if (!DCP.test(sure) || BD.test(late)) return false;
  const { source } = parseMetadata(`x 2000 ${late.replace(/(?<![a-z0-9])DCP(?![a-z0-9])/gi, ' ')}`);
  return !['remux', 'bluray'].includes(sourceOf(source, late)) && !/^B[DR]/.test(source);
}

/** What a release's name and its indexer say about it. */
export function factsOf(release: ReleaseToRead): ReleaseFacts {
  const name = capReleaseName(release.title);
  const read = parseMetadata(name);
  const tags = withoutTitle(name, read).replaceAll('_', ' ');
  const late = afterYear(tags);
  const sure = upToGroup(afterEpisodeName(late));
  const source = sourceOf(read.source, tags);
  return {
    ...languagesOf(release, read, tags),
    dubbed: /\bdub(?:bed|s)?\b/i.test(late),
    sharpness: sharpnessOf(read.resolution),
    source,
    service: source === 'web' ? serviceOf(late) : undefined,
    color: colorOf(read.visualTag, read.source, source, tags),
    hybrid: /\bhybrid\b/i.test(late),
    imax: IMAX.test(tags),
    longer: LONGER.test(tags) || DIRECTORS_CUT.test(tags),
    atmos: read.audioTag.includes('Atmos'),
    trusted: isTrusted(name, read.releaseGroup),
    cinema: CINEMA.includes(read.source) || HD_CAM.test(late) || isCinemaFile(late, sure),
    threeD: read.visualTag === '3D',
    burnedIn: BURNED_IN.test(late) || HARDCODED_SUBS.test(late) || HARDCODED.test(sure),
    aiUpscale: AI_ENHANCED.test(late) || BY_AI.test(sure) || LONE_UPSCALE.test(sure),
    badlyMade: isBadlyMade(name, read.releaseGroup),
  };
}
