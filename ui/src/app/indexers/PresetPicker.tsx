// The searchable list of indexer presets, with "Enter it manually" under it. Typing narrows the list
// by name; the arrow keys move between the search and the list. Its search is the search box's `add-indexer` target.
import { useRef, useState, type KeyboardEvent } from 'react';
import { Search } from 'lucide-react';
import { Button } from '@/components/form';
import { presets, type Preset } from './indexers';

export function PresetPicker({ onPick, onManual, autoFocus }: { onPick: (p: Preset) => void; onManual: () => void; autoFocus?: boolean }) {
  const [q, setQ] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const shown = presets.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase()));

  const move = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? items[Math.min(i + 1, items.length - 1)] : i <= 0 ? input.current : items[i - 1];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };

  return (
    <div className="flex flex-col gap-3" onKeyDown={move}>
      <div className="relative">
        <label htmlFor="preset-q" className="sr-only">
          Search indexers
        </label>
        <Search aria-hidden size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-muted" />
        <input
          id="preset-q"
          data-search-target="add-indexer"
          ref={input}
          autoFocus={autoFocus}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search indexers"
          aria-describedby="preset-hint"
          autoComplete="off"
          spellCheck={false}
          className="h-9 w-full min-w-0 rounded-sm border border-border-strong bg-surface pr-3 pl-9 text-[14px] text-text placeholder:text-text-muted"
        />
      </div>
      <p id="preset-hint" className="sr-only">
        The address is filled in. You only paste your API key.
      </p>
      <ul ref={list} aria-label="Indexers you can add" className="m-0 flex max-h-[260px] list-none flex-col overflow-y-auto rounded-sm border border-border p-0">
        {shown.map((p) => (
          <li key={p.name} className="border-b border-border last:border-b-0">
            <button
              type="button"
              onClick={() => onPick(p)}
              className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-3 px-3 text-left hover:bg-raised focus-visible:-outline-offset-2"
            >
              <span className="font-medium">{p.name}</span>
              <span className="truncate text-[13px] text-text-muted">{new URL(p.url).hostname}</span>
            </button>
          </li>
        ))}
        {shown.length === 0 && <li className="px-3.5 py-3 text-text-muted">No indexer called “{q.trim()}” in the list.</li>}
      </ul>
      <Button kind="quiet" onClick={onManual} className="self-start">
        Not in the list? Enter it manually
      </Button>
    </div>
  );
}
