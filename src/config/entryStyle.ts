// The entry style: how each entry of the stream list reads in a player, one of three ready-made
// styles, set on the Playback page. It replaces the old drag-to-build stream display (`streamDisplayConfig`): an old
// custom layout loads as the nearest style, at startup and when an old page saves one.
//  - A layout that showed the release's own name (its "clean titles" off) becomes Release name.
//  - Any other becomes Detailed or Compact, whichever shows more nearly the same details (Detailed on a tie).

export const ENTRY_STYLES = ['detailed', 'compact', 'releaseName'] as const;
export type EntryStyle = (typeof ENTRY_STYLES)[number];

/** Today's entries: the style a config without one lists in. */
export const DEFAULT_ENTRY_STYLE: EntryStyle = 'detailed';

/** Each style's name, as the Playback page says it. */
export const ENTRY_STYLE_NAMES: Record<EntryStyle, string> = { detailed: 'Detailed', compact: 'Compact', releaseName: 'Release name' };

/** The old layout's details each of Detailed and Compact shows (src/addon/streamDisplay.ts). */
const SHOWS: Record<'detailed' | 'compact', string[]> = {
  detailed: ['healthBadge', 'resolution', 'quality', 'cleanTitle', 'size', 'codec', 'visualTag', 'audioTag', 'releaseGroup',
    'indexer', 'healthProviders', 'edition', 'language', 'age'],
  compact: ['healthBadge', 'resolution', 'quality', 'size', 'visualTag', 'audioTag', 'releaseGroup'],
};

interface OldLayout {
  nameElements?: unknown;
  elements?: Record<string, { enabled?: unknown } | undefined>;
  lineGroups?: { elementIds?: unknown }[];
  cleanTitles?: unknown;
}

/** The nearest style to an old custom layout. */
export function styleOfOldLayout(old: unknown): EntryStyle {
  if (!old || typeof old !== 'object') return DEFAULT_ENTRY_STYLE;
  const o = old as OldLayout;
  const placed = [
    ...(Array.isArray(o.nameElements) ? o.nameElements : []),
    ...(Array.isArray(o.lineGroups) ? o.lineGroups.flatMap((g) => (Array.isArray(g?.elementIds) ? g.elementIds : [])) : []),
  ].filter((id): id is string => typeof id === 'string');
  const shown = new Set(placed.filter((id) => o.elements?.[id]?.enabled === true));
  if (shown.has('cleanTitle') && o.cleanTitles === false) return 'releaseName';
  const distance = (style: 'detailed' | 'compact') => {
    const s = new Set(SHOWS[style]);
    return [...shown].filter((id) => !s.has(id)).length + [...s].filter((id) => !shown.has(id)).length;
  };
  return distance('compact') < distance('detailed') ? 'compact' : 'detailed';
}

/**
 * An old layout in a config (or in the sections a save sends) becomes its nearest style, unless the same config names
 * a style itself; the old layout goes. Returns the config's style then, or null when there was no old layout.
 */
export function foldEntryStyle(c: Record<string, unknown>): EntryStyle | null {
  if (!('streamDisplayConfig' in c)) return null;
  if (c.entryStyle === undefined) c.entryStyle = styleOfOldLayout(c.streamDisplayConfig);
  delete c.streamDisplayConfig;
  return c.entryStyle as EntryStyle;
}

/** Refuse, in words, a style Codename: Kaiju doesn't have. */
export function validateEntryStyle(v: unknown): asserts v is EntryStyle {
  if (!ENTRY_STYLES.includes(v as EntryStyle)) {
    const names = ENTRY_STYLES.map((s) => ENTRY_STYLE_NAMES[s]);
    throw new Error(`Unknown entry style "${String(v)}". Pick ${names.slice(0, -1).join(', ')} or ${names.at(-1)}.`);
  }
}
