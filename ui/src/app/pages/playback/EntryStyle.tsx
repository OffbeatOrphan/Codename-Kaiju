// The entry style on the Playback page: one of three ready-made styles for how each entry of the
// stream list reads in a player, picked in the main column as a draft, with a real-size preview in
// the rail. The preview is a made-up list written by the server's own builder (GET /api/entry-styles), drawn in a
// neutral player mock: plain greys, not Codename: Kaiju's colours and not any real player's look.
import { useEffect, useId, useState, type ReactNode } from 'react';
import { box, row } from '@/components/layout';
import { cn } from '@/lib/utils';
import { ENTRY_STYLES, loadEntryPreviews, type EntryPreview, type EntryStyle } from './api';

const WORDS: Record<EntryStyle, { name: string; how: string }> = {
  detailed: { name: 'Detailed', how: 'The title, then a line each for the language, codec and size, HDR and audio, and group, indexer and age' },
  compact: { name: 'Compact', how: 'Two short lines: the source, HDR and audio, then the size and group' },
  releaseName: { name: 'Release name', how: "The release's own name as the indexer lists it, then its size and indexer" },
};

export function EntryStylePicker({ value, onChange, after }: { value: EntryStyle; onChange: (s: EntryStyle) => void; after?: ReactNode }) {
  const hid = useId();
  return (
    <section aria-labelledby={hid} className="min-w-0">
      <div className="mb-2 flex min-h-7 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h2 id={hid} className="m-0 text-[17px] leading-6 font-bold">
          How the list looks
        </h2>
        <span className="min-w-0 text-[13px] text-text-muted">Shared by every Biome: how each entry reads in your player's list; the preview shows it</span>
      </div>
      <div className={cn(box, 'overflow-hidden')}>
        <div role="radiogroup" aria-label="How the list looks" data-search-target="entry-style">
          {ENTRY_STYLES.map((s) => (
            <label key={s} className={cn(row, 'flex cursor-pointer items-center gap-3 has-[:checked]:bg-accent-soft')}>
              <input
                type="radio"
                name="entry-style"
                value={s}
                checked={value === s}
                onChange={() => onChange(s)}
                aria-describedby={`entry-style-${s}-how`}
                className="size-4 shrink-0 cursor-pointer accent-accent"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-semibold">{WORDS[s].name}</span>
                <span id={`entry-style-${s}-how`} className="text-[13px] text-text-muted">
                  {WORDS[s].how}
                </span>
              </span>
            </label>
          ))}
        </div>
      </div>
      {after}
    </section>
  );
}

export type Previews = { phase: 'loading' } | { phase: 'failed'; error: string } | { phase: 'ready'; previews: Record<EntryStyle, EntryPreview[]> };

/** Each style's made-up list, loaded once while signed in. */
export function useEntryPreviews(enabled: boolean): Previews {
  const [p, setP] = useState<Previews>({ phase: 'loading' });
  useEffect(() => {
    if (!enabled) {
      setP({ phase: 'loading' });
      return;
    }
    let live = true;
    loadEntryPreviews().then(
      (previews) => live && setP({ phase: 'ready', previews }),
      (e: unknown) => live && setP({ phase: 'failed', error: (e as Error).message }),
    );
    return () => {
      live = false;
    };
  }, [enabled]);
  return p;
}

/**
 * A player's stream list, at a phone's size, in the picked style. Beside the settings in the rail from 1280px,
 * under the picker below that (`className` says which).
 */
export function EntryStylePreview({ style, previews: p, className }: { style: EntryStyle; previews: Previews; className?: string }) {
  const head = useId();
  const entries = p.phase === 'ready' ? p.previews[style] : [];
  return (
    <figure aria-labelledby={head} className={cn('m-0 min-w-0 flex-col gap-2', className)}>
      <figcaption className="flex min-h-7 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span id={head} className="font-display text-[17px] leading-6 font-bold">
          In a player
        </span>
        <span className="text-[13px] text-text-muted">{WORDS[style].name}, an example list</span>
      </figcaption>
      <div className="w-full max-w-[360px] overflow-hidden rounded-md border border-mock-line bg-mock-bg text-mock-text [font-family:system-ui,sans-serif]">
        <div className="border-b border-mock-line px-4 py-3">
          <p className="m-0 text-[14px] font-semibold">Neon Horizon (2025)</p>
          <p className="m-0 text-[13px] text-mock-muted">{p.phase === 'ready' ? `${entries.length} ${entries.length === 1 ? 'stream' : 'streams'}` : 'Streams'}</p>
        </div>
        {p.phase === 'ready' && entries.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-2" aria-label={`Entries in the ${WORDS[style].name} style`}>
            {entries.map((e, i) => (
              <li key={i} className="grid grid-cols-[76px_minmax(0,1fr)] gap-3 rounded-sm bg-mock-row px-3 py-2.5 text-[13px] leading-snug">
                <span className="font-semibold whitespace-pre-line">{e.name}</span>
                <span className="text-mock-muted [overflow-wrap:anywhere]">
                  {e.title.split('\n').map((line, j) => (
                    <span key={j} className="block">
                      {line}
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 p-4 text-[13px] text-mock-muted" role={p.phase === 'failed' ? 'alert' : 'status'}>
            {p.phase === 'failed'
              ? `The preview could not be loaded: ${p.error} Reload the page to try again.`
              : 'Loading the preview…'}
          </p>
        )}
      </div>
      <p className="m-0 text-[13px] text-text-muted">✅ marks a release already checked and healthy.</p>
    </figure>
  );
}
