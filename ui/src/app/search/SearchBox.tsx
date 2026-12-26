// The search box at the top of the content. Click it, press `/` or
// Ctrl+K; results drop down grouped (Pages, Indexers, Settings, Actions); ↑ ↓ move, Enter or a click goes to the page
// and focuses the setting. Escape closes the results; a second Escape clears the box and gives focus back to where it
// was before `/` or Ctrl+K. No key hints are shown, and there are no other shortcuts.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useSearchEntries, type SearchEntry } from './entries';
import { findEntries } from './match';

/** What a search result asks the page it opens: focus this `data-search-target` (or the title, when null). */
interface Landing {
  searchTarget: string | null;
}

/** Inputs that take no typed text: `/` from one of them opens the search, never swallowed by a focused checkbox. */
const NOT_TEXT = ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'];

function typing(t: EventTarget | null) {
  const e = t as HTMLElement | null;
  if (!e) return false;
  if (e.tagName === 'INPUT') return !NOT_TEXT.includes((e as HTMLInputElement).type);
  return e.tagName === 'TEXTAREA' || e.tagName === 'SELECT' || e.isContentEditable;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Focus the result's setting once the page shows it; the page's title when it has no target or never shows it. */
function land(target: string | null, isCurrent: () => boolean) {
  const until = Date.now() + 1500;
  // Once the viewer presses a key or the pointer, they have moved on: never take focus from them.
  let moved = false;
  const stop = () => { moved = true; };
  window.addEventListener('keydown', stop, true);
  window.addEventListener('pointerdown', stop, true);
  const done = () => {
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('pointerdown', stop, true);
  };
  const step = () => {
    if (moved || !isCurrent()) return done();
    const el = target ? document.querySelector<HTMLElement>(`[data-search-target="${CSS.escape(target)}"]`) : null;
    if (el) {
      // In a radio group the picked radio, as Tab reaches it, not the first (Detailed) when another is picked.
      const to = el.matches(FOCUSABLE) || el.tabIndex >= 0 || el.hasAttribute('tabindex') ? el
        : (el.querySelector<HTMLElement>('input[type=radio]:checked') ?? el.querySelector<HTMLElement>(FOCUSABLE) ?? el);
      to.focus({ preventScroll: true });
      to.scrollIntoView({ block: 'center' });
      return done();
    }
    if (target && Date.now() < until) {
      requestAnimationFrame(step);
      return;
    }
    document.querySelector<HTMLElement>('main h1')?.focus();
    done();
  };
  requestAnimationFrame(step);
}

export function SearchBox() {
  const entries = useSearchEntries();
  const navigate = useNavigate();
  const location = useLocation();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  /** Where focus was before `/` or Ctrl+K, to give it back on Escape. */
  const back = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const k = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k';
      const slash = e.key === '/' && !typing(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (!k && !slash) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return; // an open dialog owns the keys
      e.preventDefault();
      const was = document.activeElement as HTMLElement | null;
      if (was !== input.current) back.current = was && was !== document.body ? was : null;
      input.current?.focus();
      setOpen(true);
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  // A result was chosen: once its page is showing, focus its setting, then forget the landing so Back and reload don't
  // repeat it.
  useEffect(() => {
    const landing = location.state as (Landing & Record<string, unknown>) | null;
    if (!landing || !('searchTarget' in landing)) return;
    const path = location.pathname;
    land(landing.searchTarget, () => window.location.pathname === path);
    const { searchTarget: _, ...rest } = landing;
    navigate(location.pathname + location.search + location.hash, {
      replace: true,
      state: Object.keys(rest).length ? rest : null,
    });
  }, [location.key]);

  const groups = useMemo(() => findEntries(entries, q), [entries, q]);
  const list = useMemo(() => groups.flatMap((g) => g.entries), [groups]);
  const at = Math.min(active, Math.max(0, list.length - 1));
  const optionId = (e: SearchEntry) => `search-opt-${e.id}`;

  const go = (e: SearchEntry | undefined) => {
    if (!e) return;
    setOpen(false);
    setQ('');
    setActive(0);
    back.current = null;
    const samePath = new URL(e.to, window.location.origin).pathname === location.pathname;
    const kept = samePath && location.state && typeof location.state === 'object' ? (location.state as Record<string, unknown>) : {};
    const state: Landing & Record<string, unknown> = { ...kept, searchTarget: e.target ?? null };
    navigate(e.to, { state });
  };

  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) return setOpen(true);
      setActive((at + 1) % Math.max(1, list.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) return setOpen(true);
      setActive((at - 1 + list.length) % Math.max(1, list.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (open) go(list[at]);
      else setOpen(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (open) return setOpen(false);
      setQ('');
      const to = back.current;
      back.current = null;
      if (to?.isConnected) to.focus();
    } else if (e.key === 'Tab') setOpen(false);
  };

  return (
    <div
      ref={wrap}
      className="relative"
      onBlur={(e) => {
        if (!wrap.current?.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <label htmlFor="app-search" className="sr-only">
        Search pages, indexers, settings
      </label>
      <Search aria-hidden size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-muted" />
      <input
        id="app-search"
        ref={input}
        type="text"
        value={q}
        autoComplete="off"
        spellCheck={false}
        placeholder="Search pages, indexers, settings…"
        role="combobox"
        // Expanded only while the list shows: "Nothing matches" is a status line, not an empty list.
        aria-expanded={open && list.length > 0}
        aria-controls={open && list.length > 0 ? 'app-search-list' : undefined}
        aria-autocomplete="list"
        aria-activedescendant={open && list[at] ? optionId(list[at]) : undefined}
        onClick={() => setOpen(true)}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={key}
        className="h-10 w-full min-w-0 rounded-sm border border-border-strong bg-bg pr-3 pl-9 text-[14px] text-text placeholder:text-text-muted"
      />
      {open && (
        <div className="absolute top-[calc(100%+8px)] left-0 z-50 w-full min-w-[min(380px,calc(100vw-32px))] overflow-hidden rounded-md border border-border bg-surface shadow-pop">
          {list.length === 0 ? (
            <p role="status" className="m-0 px-4 py-3 text-text-muted">
              Nothing matches “{q.trim()}”. Try a page or a setting’s name, such as Indexers or TMDB.
            </p>
          ) : (
            <div id="app-search-list" role="listbox" aria-label="Search results" className="max-h-[60vh] overflow-y-auto py-2">
              {groups.map((g) => (
                <div key={g.group} role="group" aria-label={g.group}>
                  <div aria-hidden className="px-4 pt-2.5 pb-1 text-[13px] font-semibold text-text-muted">
                    {g.group}
                  </div>
                  {g.entries.map((e) => {
                    const i = list.indexOf(e);
                    return (
                      <div
                        key={e.id}
                        id={optionId(e)}
                        role="option"
                        aria-selected={i === at}
                        onMouseDown={(ev) => ev.preventDefault()}
                        onMouseMove={() => setActive(i)}
                        onClick={() => go(e)}
                        className={cn(
                          'relative mx-2 flex min-h-10 cursor-pointer items-center justify-between gap-4 rounded-sm px-3',
                          // The chosen result: a fill plus the accent bar the sidebar marks its page with (the fill
                          // alone is too faint to see).
                          i === at && 'bg-raised before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-full before:bg-accent',
                        )}
                      >
                        <span data-label className="min-w-0 font-medium">
                          {e.label}
                        </span>
                        {e.detail && <span className="min-w-0 shrink-0 text-right text-[13px] text-text-muted">{e.detail}</span>}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
