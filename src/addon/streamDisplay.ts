// The words of each stream list entry: its `name` (the player's narrow left column) and `title` (the
// lines beside it), in the entry style the Playback page sets (src/config/entryStyle.ts):
//  - Detailed: today's entries, a line for each kind of detail, each with its icon.
//  - Compact: two short lines, the source, HDR and audio, then the size and release group.
//  - Release name: the release's own name, then its size and indexer.
// The health badge (checked and ready, or not) leads the name in every style.

import type { EntryStyle } from '../config/entryStyle.js';

const EDITION_DISPLAY: Record<string, string> = {
  'Extended Edition': 'Extended',
};

export interface StreamDisplayData {
  resolutionDisplay: string;
  quality: string;
  cleanTitle: string;
  rawTitle: string;
  encode: string;
  displaySize: string;
  visualTag: string;
  audioTag: string;
  releaseGroup: string;
  indexer: string;
  /** A badge before the resolution: the entry style previews' own (a list's Sources carry none: unchecked). */
  statusBadge?: string;
  /** The top line of the entry's text, a line of its own, in every style: an odd name the name lookup left unsure
   *  (`NAME_MARK`). */
  nameMark?: string;
  edition: string;
  language: string;
  age: string;
  bitrate: string;
  isSeasonPack: boolean;
}

const known = (v: string | undefined) => !!v && v !== 'Unknown';

export function buildStreamDisplay(data: StreamDisplayData, style: EntryStyle = 'detailed'): { name: string; title: string } {
  if (style === 'compact') {
    const lines = [[data.quality, data.visualTag, data.audioTag], [data.displaySize, data.releaseGroup]]
      .map((parts) => parts.filter(known).join(' · '))
      .filter(Boolean);
    return { name: [data.statusBadge, data.resolutionDisplay].filter(Boolean).join(' '), title: [data.nameMark, ...lines].filter(Boolean).join('\n') };
  }
  if (style === 'releaseName') {
    const facts = [data.displaySize, data.indexer].filter(known).join(' · ');
    return { name: [data.statusBadge, data.resolutionDisplay].filter(Boolean).join(' '), title: [data.nameMark, data.rawTitle, facts].filter(Boolean).join('\n') };
  }
  const streamName = [data.statusBadge, data.resolutionDisplay, data.quality].filter(Boolean).join('\n');
  const titleLine = data.isSeasonPack ? `📦 ${data.cleanTitle}` : `🎬 ${data.cleanTitle}`;
  const editionLangSpecs: string[] = [];
  if (data.edition && data.edition !== 'Standard') editionLangSpecs.push(`🏷️ ${EDITION_DISPLAY[data.edition] || data.edition}`);
  if (data.language && data.language !== 'Unknown') editionLangSpecs.push(`🗣️ ${data.language}`);
  const editionLangLine = editionLangSpecs.length > 0 ? `  ${editionLangSpecs.join('  ')}` : null;
  const sizeCodecSpecs: string[] = [];
  if (data.encode !== 'Unknown') sizeCodecSpecs.push(`⚙️ ${data.encode}`);
  sizeCodecSpecs.push(`💾 ${data.displaySize}`);
  const sizeCodecLine = `  ${sizeCodecSpecs.join('  ')}`;
  const tagSpecs: string[] = [];
  if (data.visualTag !== 'Unknown') tagSpecs.push(`🎨 ${data.visualTag}`);
  if (data.audioTag !== 'Unknown') tagSpecs.push(`🔊 ${data.audioTag}`);
  const tagLine = tagSpecs.length > 0 ? `  ${tagSpecs.join('  ')}` : null;
  const metaSpecs = [`🏴‍☠️ ${data.releaseGroup}`, `🗂️ ${data.indexer}`];
  if (data.age) metaSpecs.push(`📅 ${data.age}`);
  const metaLine = `  ${metaSpecs.join('  ')}`;
  const bitrateLine = data.bitrate ? `  📊 ${data.bitrate}` : null;
  const streamTitle = [data.nameMark ?? null, titleLine, editionLangLine, sizeCodecLine, tagLine, metaLine, bitrateLine]
    .filter(Boolean).join('\n');
  return { name: streamName, title: streamTitle };
}
