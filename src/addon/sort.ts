/**
 * Result Sorting
 *
 * The old setting "what to prefer", for a Biome without answers: `filterConfig.sortOrder` orders five keys (resolution `quality`,
 * source `videoTag`, `size`, HDR `visualTag`, audio `audioTag`); the first that tells a pair apart decides its order.
 * Within each, the order is fixed (resolution best first, sources from REMUX down, the biggest first, and so on).
 */

import { parseQuality, parseSource, parseVisualTag, visualTagFilterKey, parseAudioTag } from '../parsers/metadataParsers.js';
import { PREFER_DEFAULT, RESOLUTIONS } from '../config/resultsSettings.js';
import type { FilterConfig } from '../types.js';

const VIDEO_PRIORITY = ['BluRay REMUX', 'REMUX', 'BDMUX', 'BRMUX', 'BluRay', 'WEB-DL', 'WEB', 'DLMUX', 'UHDRip', 'BDRip', 'WEB-DLRip', 'WEBRip', 'BRRip', 'DCP', 'WEBCap', 'VODR', 'HDTV', 'HDTVRip', 'SATRip', 'TVRip', 'PPVRip', 'DVD', 'DVDRip', 'PDTV', 'SDTV', 'HDRip', 'SCR', 'WORKPRINT', 'TeleCine', 'TeleSync', 'CAM', 'VHSRip', 'Unknown'];
const VISUAL_TAG_PRIORITY = ['DV', 'HDR+DV', 'HDR10+', 'HDR', '10bit', 'AI', 'SDR', '3D', 'Unknown'];
const AUDIO_TAG_PRIORITY = ['Atmos (TrueHD)', 'DTS:X', 'Atmos (DD+)', 'TrueHD', 'DTS-HD MA', 'FLAC', 'DTS-HD', 'DD+', 'DTS-ES', 'DTS', 'AAC', 'DD', 'Opus', 'PCM', 'MP3', 'Unknown'];

/** A rank in a fixed list; anything the list doesn't name goes after it. */
const rankIn = (list: string[], value: string): number => {
  const i = list.indexOf(value);
  return i >= 0 ? i : 999;
};

/** Where an HDR kind (visualTagFilterKey) or an audio kind (parseAudioTag) stands, the best first (also Gemini's, play/gemini.ts). */
export const visualRank = (visualTag: string): number => rankIn(VISUAL_TAG_PRIORITY, visualTag);
export const audioRank = (audioTag: string): number => rankIn(AUDIO_TAG_PRIORITY, audioTag);

const RANKS: Record<string, (r: any) => number> = {
  quality: (r) => rankIn(RESOLUTIONS, parseQuality(r.title)),
  videoTag: (r) => rankIn(VIDEO_PRIORITY, parseSource(r.title)),
  // The biggest first: a season pack by its size per episode.
  size: (r) => -(r.estimatedEpisodeSize ?? r.size ?? 0),
  visualTag: (r) => visualRank(visualTagFilterKey(parseVisualTag(r.title))),
  audioTag: (r) => audioRank(parseAudioTag(r.title)),
};

/**
 * Sort results by the configured prefer order.
 */
export function sortResults(allResults: any[], filterConfig?: FilterConfig): any[] {
  const order = (filterConfig?.sortOrder ?? PREFER_DEFAULT).filter((k) => k in RANKS);
  const keyed = allResults.map((r) => ({ r, keys: order.map((k) => RANKS[k](r)) }));
  keyed.sort((a, b) => {
    // Deprioritized always sorts to the bottom: set by applyRemakeFilter for yearless season packs of remade titles.
    const aDep = a.r._deprioritized === true;
    const bDep = b.r._deprioritized === true;
    if (aDep !== bDep) return aDep ? 1 : -1;
    for (let i = 0; i < order.length; i++) if (a.keys[i] !== b.keys[i]) return a.keys[i] - b.keys[i];
    return 0;
  });
  return keyed.map((k) => k.r);
}
