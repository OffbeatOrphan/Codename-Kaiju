// The Playback page's preview of each entry style: three made-up releases of one film, read by the same parsers
// and written by the same builder (streamDisplay.ts) as a real stream list, so the preview is what a player shows.
import { parseQuality, parseCodec, parseSource, parseVisualTag, parseAudioTag, parseReleaseGroup, parseCleanTitle, parseYear,
  parseEdition, parseLanguage, resolutionToDisplay, formatBytes } from '../parsers/metadataParsers.js';
import { buildStreamDisplay } from './streamDisplay.js';
import { ENTRY_STYLES, type EntryStyle } from '../config/entryStyle.js';

const GB = 1024 ** 3;
/** Each made-up release: its name, size, indexer, age, and whether it was checked and ready (✅) or not yet. */
const SAMPLES = [
  { title: 'Neon.Horizon.2025.2160p.BluRay.REMUX.HEVC.HDR10+.TrueHD.Atmos-GALAXY', size: 58.2 * GB, indexer: 'Indexer A', age: '3d', badge: '✅' },
  { title: 'Neon.Horizon.2025.1080p.WEB-DL.DDP5.1.H.264-FLUX', size: 6.4 * GB, indexer: 'Indexer B', age: '12d', badge: '' },
  { title: 'Neon.Horizon.2025.720p.WEBRip.x265.AAC-ELITE', size: 1.9 * GB, indexer: 'Indexer A', age: '12d', badge: '' },
];

/** One entry as a player gets it, with its resolution (the parser's name) so the page can leave out an unticked one. */
export type EntryPreview = { name: string; title: string; resolution: string };

/** The made-up list in each style. */
export function entryStylePreviews(): Record<EntryStyle, EntryPreview[]> {
  const data = SAMPLES.map((s) => {
    const year = parseYear(s.title);
    return {
      resolution: parseQuality(s.title),
      resolutionDisplay: resolutionToDisplay(parseQuality(s.title)), quality: parseSource(s.title),
      cleanTitle: year ? `${parseCleanTitle(s.title)} (${year})` : parseCleanTitle(s.title), rawTitle: s.title,
      encode: parseCodec(s.title), displaySize: formatBytes(s.size), visualTag: parseVisualTag(s.title), audioTag: parseAudioTag(s.title),
      releaseGroup: parseReleaseGroup(s.title), indexer: s.indexer, statusBadge: s.badge,
      edition: parseEdition(s.title), language: parseLanguage(s.title), age: s.age, bitrate: '', isSeasonPack: false,
    };
  });
  return Object.fromEntries(ENTRY_STYLES.map((style) => [style, data.map((d) => ({ ...buildStreamDisplay(d, style), resolution: d.resolution }))])) as Record<EntryStyle, EntryPreview[]>;
}
