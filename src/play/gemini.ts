/**
 * Gemini: a ready Source no worse than one above it in the list, which the Hunt plays without
 * waiting for the one above. The six things it goes by are all here, and may change with
 * the sort, read with the sort's parsers and its HDR and audio order. What a name does not say is never
 * "the same": a wrong no costs a wait, a wrong yes plays a worse Source. A maybe is never a sure Source's Gemini, nor a
 * pack listed last (`listedLast`) one's that is not: the Walk sees to both (walk.ts, goesBefore).
 */

import { parseMetadata, parseSeasonPack, visualTagFilterKey, type ParsedMetadata } from '../parsers/metadataParsers.js';
import { visualRank, audioRank } from '../addon/sort.js';
import type { RegenerationCandidate } from './types.js';

/** At least this part of the size of the one above. */
const GEMINI_SIZE = 0.75;

/** A season pack by its size per episode; a pack nobody worked that out for (an ID search's find) has no size here. A
 *  file of several episodes by its size per episode too, when that is known. */
const sizeOf = (c: RegenerationCandidate): number | undefined =>
  (c.isSeasonPack || parseSeasonPack(c.title) ? c.episodeSize : c.episodeSize ?? c.size) || undefined;

const sameKnown = (ready: string, above: string): boolean => ready === above && ready !== 'Unknown';

function hdrAsGood(ready: string, above: string): boolean {
  if (ready === above) return true;
  // Dolby Vision alone, the sort's best, can show wrong colours on a screen without it: as good only as another. An AI
  // upscale is no step of HDR, though the sort ranks it as one. (3D, ranked so too, is never listed.)
  return ready !== 'DV' && ready !== 'AI' && above !== 'AI' && visualRank(ready) <= visualRank(above);
}

/** The words that name a cut. `parseMetadata`'s edition is one word, `Remastered` before any cut, and misses many. */
const CUT_WORDS = /\b(?:extended|theatrical|unrated|uncut|uncensored|redux|imax|superfan|noir|b&w|black (?:and|&) (?:white|chrome)|colou?ri[sz]ed|fan ?edit|dc|\w+ (?=(?:cut|edition|version)\b))/g;
const cutsOf = (title: string): string =>
  [...new Set((title.toLowerCase().replace(/['’]/g, '').replace(/[._\s-]+/g, ' ').match(CUT_WORDS) ?? []).map(w => (w === 'dc' ? 'directors' : w.trim())))].sort().join();

/** Languages the library only counts, without saying which. */
const UNNAMED = ['multi audio', 'dual audio', 'multi subs'];
/** The languages a name gives, sorted; undefined when it names none. `GERMAN.DL` is German and the original. */
function languagesOf(title: string, m: ParsedMetadata): string | undefined {
  if (m.languages.every(l => UNNAMED.includes(l))) return undefined;
  return [...m.languages, ...(/(?<!WEB[ ._-]?)\bDL\b/i.test(title) ? ['original'] : [])].sort().join();
}

export function isGemini(ready: RegenerationCandidate, above: RegenerationCandidate): boolean {
  const r = parseMetadata(ready.title), a = parseMetadata(above.title);
  const size = sizeOf(ready), sizeAbove = sizeOf(above);
  const languages = languagesOf(ready.title, r);
  return sameKnown(r.resolution, a.resolution)
    && sameKnown(r.source, a.source)
    && hdrAsGood(visualTagFilterKey(r.visualTag), visualTagFilterKey(a.visualTag)) && audioRank(r.audioTag) <= audioRank(a.audioTag)
    && r.edition === a.edition && cutsOf(ready.title) === cutsOf(above.title)
    // No foreign dub: no other language named (read as English), or the same ones as the one above. A `GERMAN.DL` or
    // `MULTi` name holds the original too, but often plays the dub first.
    && (r.language === 'English' || (languages !== undefined && languages === languagesOf(above.title, a)))
    && size !== undefined && sizeAbove !== undefined && size >= GEMINI_SIZE * sizeAbove;
}
