// The entry style: how each entry of the stream list reads in a player, one of three ready-made
// styles, set on the Playback page.

export const ENTRY_STYLES = ['detailed', 'compact', 'releaseName'] as const;
export type EntryStyle = (typeof ENTRY_STYLES)[number];

/** Today's entries: the style a config without one lists in. */
export const DEFAULT_ENTRY_STYLE: EntryStyle = 'detailed';

/** Each style's name, as the Playback page says it. */
export const ENTRY_STYLE_NAMES: Record<EntryStyle, string> = { detailed: 'Detailed', compact: 'Compact', releaseName: 'Release name' };

/** Refuse, in words, a style Codename: Kaiju doesn't have. */
export function validateEntryStyle(v: unknown): asserts v is EntryStyle {
  if (!ENTRY_STYLES.includes(v as EntryStyle)) {
    const names = ENTRY_STYLES.map((s) => ENTRY_STYLE_NAMES[s]);
    throw new Error(`Unknown entry style "${String(v)}". Pick ${names.slice(0, -1).join(', ')} or ${names.at(-1)}.`);
  }
}
