// The Results page: the Device profiles at the top (Profiles.tsx), then the picked profile's three settings, edited
// as a draft and saved together from the Unsaved changes bar: which resolutions to show, what to prefer in order
// (up/down buttons or dragging), and how many entries per resolution; and the entry style, shared by every profile,
// with its preview in the rail. Each profile keeps its own draft while another is picked; Save saves them all.
// Leaving the page without saving keeps the saved ones.
import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CircleX, GripVertical } from 'lucide-react';
import { Block, MainAndRail, PageHead, row } from '@/components/layout';
import { UnsavedBar, type DraftState } from '@/components/UnsavedBar';
import { cn } from '@/lib/utils';
import type { Page } from '@/pages';
import { loadResults, saveResults, type EntryStyle, type ResultsSettings } from './api';
import { loadProfiles, saveProfileSettings, type Profile, type ProfileSettings } from './profiles';
import { Profiles } from './Profiles';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { EntryStylePicker, EntryStylePreview, useEntryPreviews } from './EntryStyle';

/** The resolutions, best first, as the tick boxes show them. */
const RESOLUTIONS: [string, string][] = [
  ['4k', '4K'], ['1440p', '1440p'], ['1080p', '1080p'], ['720p', '720p'], ['576p', '576p'], ['540p', '540p'],
  ['480p', '480p'], ['360p', '360p'], ['240p', '240p'], ['144p', '144p'], ['Unknown', 'Unknown resolution'],
];

const PREFER: Record<string, { name: string; how: string }> = {
  quality: { name: 'Resolution', how: 'Higher first: 4K, then 1440p, then 1080p' },
  videoTag: { name: 'Source', how: 'Remux, then Blu-ray, then web' },
  size: { name: 'Size', how: 'Bigger first' },
  visualTag: { name: 'HDR', how: 'Dolby Vision, then HDR10+, then HDR' },
  audioTag: { name: 'Audio', how: 'Atmos and lossless first' },
};

const PER_RESOLUTION = [1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, 50];

/** JSON with every object's keys sorted: the hidden resolutions are a map, and their order means nothing. */
const canonical = (v: unknown): string =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
    : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v);

type Saved = { profiles: Profile[]; entryStyle: EntryStyle };
type Load = { phase: 'loading' } | { phase: 'failed'; error: string } | { phase: 'ready'; saved: Saved };

export function ResultsPage({ page }: { page: Page }) {
  const { status } = useAuth();
  return (
    <div className="flex flex-col gap-6">
      <PageHead title={page.title} sub={page.summary} />
      {status === 'authenticated' ? (
        <ResultsEditor />
      ) : status === 'loading' ? (
        <p className="m-0 text-text-muted" role="status">Loading…</p>
      ) : status === 'unreachable' ? (
        <Problem>Codename: Kaiju didn't answer. Check it is running, then reload the page.</Problem>
      ) : (
        <MainAndRail
          main={
            <Block title="Sign in first" note="Your Results settings show once you are signed in">
              <SignInForm />
            </Block>
          }
        />
      )}
    </div>
  );
}

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <p className="m-0 inline-flex items-start gap-1.5 font-medium text-danger" role="alert">
      <CircleX aria-hidden size={16} strokeWidth={2.25} className="mt-[3px] shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/** Each profile's settings as the page edits them: its own three with the shared Entry style. */
const withStyle = (p: Profile, entryStyle: EntryStyle): ResultsSettings => ({ ...p.filters, entryStyle });
const filtersOf = ({ entryStyle: _, ...f }: ResultsSettings): ProfileSettings => f;

function ResultsEditor() {
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [picked, setPicked] = useState('');
  // The drafts: each profile's own three settings (by key) and the shared Entry style; a profile not in `drafts` is as saved.
  const [drafts, setDrafts] = useState<Record<string, ProfileSettings>>({});
  const [style, setStyle] = useState<EntryStyle>('detailed');
  const [saveState, setSaveState] = useState<DraftState>({ phase: 'clean' });
  const previews = useEntryPreviews();

  useEffect(() => {
    let live = true;
    Promise.all([loadResults(), loadProfiles()]).then(
      ([results, profiles]) => {
        if (!live) return;
        setLoad({ phase: 'ready', saved: { profiles, entryStyle: results.entryStyle } });
        setStyle(results.entryStyle);
        setPicked(profiles[0]?.key ?? '');
      },
      (e: unknown) => live && setLoad({ phase: 'failed', error: (e as Error).message }),
    );
    return () => {
      live = false;
    };
  }, []);

  const saved = load.phase === 'ready' ? load.saved : null;
  const savedOf = (key: string) => saved?.profiles.find((p) => p.key === key);
  // The profiles whose draft differs from what is saved, by value, not by key order (a change undone by hand, or
  // resolutions hidden again in another order, is no change).
  const unsaved = new Set(Object.entries(drafts).filter(([k, d]) => { const p = savedOf(k); return p && canonical(p.filters) !== canonical(d); }).map(([k]) => k));
  const dirty = !!saved && (unsaved.size > 0 || style !== saved.entryStyle);
  // The bar's words follow the draft: a change after "Saved" or a refused save is unsaved again.
  const bar: DraftState = saveState.phase === 'saving' ? saveState : dirty ? (saveState.phase === 'failed' ? saveState : { phase: 'dirty' }) : saveState.phase === 'saved' ? saveState : { phase: 'clean' };

  const shown = savedOf(picked) ?? saved?.profiles[0];
  const draft: ResultsSettings | null = shown ? { ...(drafts[shown.key] ?? shown.filters), entryStyle: style } : null;

  const edit = (f: (d: ResultsSettings) => ResultsSettings) => {
    if (!draft || !shown) return;
    const next = f(draft);
    setDrafts((ds) => ({ ...ds, [shown.key]: filtersOf(next) }));
    setStyle(next.entryStyle);
    if (saveState.phase !== 'saving') setSaveState({ phase: 'dirty' });
  };

  /** Put a profile the server answered with in place of the saved one. */
  const savedNow = (p: Profile) =>
    setLoad((l) => (l.phase === 'ready' ? { phase: 'ready', saved: { ...l.saved, profiles: l.saved.profiles.map((q) => (q.key === p.key ? p : q)) } } : l));

  const save = async () => {
    if (!saved) return;
    setSaveState({ phase: 'saving' });
    try {
      // The default's three settings go with the shared Entry style to /api/settings, as before profiles; each other
      // profile's to its own.
      const def = saved.profiles.find((p) => p.default);
      if (def && (unsaved.has(def.key) || style !== saved.entryStyle)) {
        const now = await saveResults(withStyle({ ...def, filters: drafts[def.key] ?? def.filters }, style));
        savedNow({ ...def, filters: filtersOf(now) });
        setLoad((l) => (l.phase === 'ready' ? { phase: 'ready', saved: { ...l.saved, entryStyle: now.entryStyle } } : l));
        setStyle(now.entryStyle);
        setDrafts(({ [def.key]: _, ...rest }) => rest);
      }
      for (const key of unsaved) {
        if (key === def?.key) continue;
        savedNow(await saveProfileSettings(key, drafts[key]));
        setDrafts(({ [key]: _, ...rest }) => rest);
      }
      setSaveState({ phase: 'saved' });
    } catch (e) {
      setSaveState({ phase: 'failed', error: (e as Error).message });
    }
  };

  const discard = () => {
    setDrafts({});
    if (saved) setStyle(saved.entryStyle);
    setSaveState({ phase: 'clean' });
  };

  const profilesChanged = (f: (ps: Profile[]) => Profile[]) =>
    setLoad((l) => (l.phase === 'ready' ? { phase: 'ready', saved: { ...l.saved, profiles: f(l.saved.profiles) } } : l));

  if (load.phase === 'loading') return <p className="m-0 text-text-muted" role="status">Loading your Results settings…</p>;
  if (load.phase === 'failed') return <Problem>Your Results settings could not be loaded: {load.error} Reload the page to try again.</Problem>;
  if (!draft || !shown) return null;
  return (
    <MainAndRail
      main={
        <>
          <Profiles
            profiles={load.saved.profiles}
            picked={shown.key}
            unsaved={unsaved}
            onPick={setPicked}
            onAdded={(p) => {
              profilesChanged((ps) => [...ps, p]);
              setPicked(p.key);
            }}
            onChanged={(p) => profilesChanged((ps) => ps.map((q) => (q.key === p.key ? { ...p, filters: q.filters } : q)))}
            onDeleted={(key) => {
              profilesChanged((ps) => ps.filter((q) => q.key !== key));
              setDrafts(({ [key]: _, ...rest }) => rest);
              if (key === shown.key) setPicked(load.saved.profiles[0].key);
            }}
          />
          <p className="m-0 -mb-4 border-l-4 border-accent pl-3 text-[17px] leading-6 font-bold break-words">
            Settings for {shown.name}
          </p>
          <Resolutions draft={draft} edit={edit} />
          <PreferOrder order={draft.sortOrder} setOrder={(sortOrder) => edit((d) => ({ ...d, sortOrder }))} />
          <PerResolution draft={draft} edit={edit} />
          <EntryStylePicker value={draft.entryStyle} onChange={(entryStyle) => edit((d) => ({ ...d, entryStyle }))} />
          {/* Below 1280px the rail goes under the page: the preview stays right under the picker instead. */}
          <EntryStylePreview style={draft.entryStyle} previews={previews} hidden={draft.enabledPriorities.resolution} className="flex xl:hidden" />
          {/* In the main column, so it is as wide as the settings it saves. */}
          <UnsavedBar state={bar} onSave={save} onDiscard={discard} />
        </>
      }
      rail={<EntryStylePreview style={draft.entryStyle} previews={previews} hidden={draft.enabledPriorities.resolution} className="hidden xl:sticky xl:top-4 xl:flex" />}
    />
  );
}

function Resolutions({ draft, edit }: { draft: ResultsSettings; edit: (f: (d: ResultsSettings) => ResultsSettings) => void }) {
  const hidden = draft.enabledPriorities.resolution;
  const shown = RESOLUTIONS.filter(([r]) => hidden[r] !== false).length;
  const toggle = (r: string, show: boolean) =>
    edit((d) => {
      const resolution = { ...d.enabledPriorities.resolution };
      if (show) delete resolution[r];
      else resolution[r] = false;
      return { ...d, enabledPriorities: { ...d.enabledPriorities, resolution } };
    });
  return (
    <Block title="Resolutions to show" note="A release in an unticked resolution is left out of the list">
      <fieldset data-search-target="results-resolutions" className="m-0 border-0 p-0">
        <legend className="sr-only">Resolutions to show</legend>
        <div className="grid grid-cols-2 gap-x-4 px-4 py-3 sm:grid-cols-3 md:grid-cols-4">
          {RESOLUTIONS.map(([r, label]) => {
            const on = hidden[r] !== false;
            // The last ticked one can't be unticked: a list with no resolution would always be empty.
            const last = on && shown === 1;
            return (
              <label key={r} className={cn('flex min-h-10 items-center gap-2.5', last ? 'cursor-not-allowed' : 'cursor-pointer')}>
                <input
                  type="checkbox"
                  checked={on}
                  aria-disabled={last || undefined}
                  onChange={(e) => !last && toggle(r, e.target.checked)}
                  className="size-4 shrink-0 cursor-[inherit] accent-accent"
                />
                <span>{label}</span>
              </label>
            );
          })}
        </div>
        {shown === 1 && <p className="m-0 px-4 pb-3 text-[13px] text-text-muted">At least one resolution stays ticked.</p>}
      </fieldset>
    </Block>
  );
}

function PreferOrder({ order, setOrder }: { order: string[]; setOrder: (o: string[]) => void }) {
  const [said, setSaid] = useState('');
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  // After a move by button, focus stays on the moved item: on the same arrow, or the other one at either end.
  const focusAfter = useRef<{ key: string; dir: 'up' | 'down' } | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    const f = focusAfter.current;
    if (!f) return;
    focusAfter.current = null;
    const i = order.indexOf(f.key);
    const dir = (f.dir === 'up' && i === 0) || (f.dir === 'down' && i === order.length - 1) ? (f.dir === 'up' ? 'down' : 'up') : f.dir;
    buttons.current.get(`${f.key}:${dir}`)?.focus();
  }, [order]);

  const move = (from: number, to: number) => {
    if (to < 0 || to >= order.length || from === to) return;
    const next = [...order];
    const [k] = next.splice(from, 1);
    next.splice(to, 0, k);
    setOrder(next);
    setSaid(`${PREFER[k].name} moved to ${to + 1} of ${next.length}.`);
  };

  return (
    <Block title="What to prefer" note="Top first; the first one that tells two releases apart decides">
      <ol data-search-target="results-prefer" className="m-0 list-none p-0" aria-label="What to prefer, in order">
        {order.map((k, i) => (
          <li
            key={k}
            draggable
            onDragStart={(e) => {
              setDragging(i);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', k);
            }}
            onDragOver={(e) => {
              if (dragging === null) return;
              e.preventDefault();
              setOver(i);
            }}
            onDragLeave={() => setOver((o) => (o === i ? null : o))}
            onDrop={(e) => {
              e.preventDefault();
              if (dragging !== null) move(dragging, i);
              setDragging(null);
              setOver(null);
            }}
            onDragEnd={() => {
              setDragging(null);
              setOver(null);
            }}
            className={cn(
              row,
              'flex cursor-grab items-center gap-3 bg-surface',
              dragging === i && 'opacity-60',
              over === i && dragging !== i && 'bg-accent-soft',
            )}
          >
            <GripVertical aria-hidden size={16} className="shrink-0 cursor-grab text-text-muted" />
            <span className="w-5 shrink-0 text-text-muted tabular-nums">{i + 1}.</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-semibold">{PREFER[k].name}</span>
              <span className="text-[13px] text-text-muted">{PREFER[k].how}</span>
            </span>
            <span className="flex shrink-0 gap-1.5">
              {(['up', 'down'] as const).map((dir) => {
                const Icon = dir === 'up' ? ArrowUp : ArrowDown;
                const to = dir === 'up' ? i - 1 : i + 1;
                return (
                  <button
                    key={dir}
                    type="button"
                    ref={(b) => {
                      if (b) buttons.current.set(`${k}:${dir}`, b);
                      else buttons.current.delete(`${k}:${dir}`);
                    }}
                    aria-label={`Move ${PREFER[k].name} ${dir}`}
                    disabled={to < 0 || to >= order.length}
                    onClick={() => {
                      focusAfter.current = { key: k, dir };
                      move(i, to);
                    }}
                    className="inline-flex size-8 cursor-pointer items-center justify-center rounded-sm border border-border-strong bg-surface text-text hover:bg-raised disabled:cursor-not-allowed disabled:border-border disabled:text-text-muted"
                  >
                    <Icon aria-hidden size={16} />
                  </button>
                );
              })}
            </span>
          </li>
        ))}
      </ol>
      <p role="status" className="sr-only">
        {said}
      </p>
    </Block>
  );
}

function PerResolution({ draft, edit }: { draft: ResultsSettings; edit: (f: (d: ResultsSettings) => ResultsSettings) => void }) {
  const n = draft.maxStreamsPerResolution;
  const choices = n === undefined || PER_RESOLUTION.includes(n) ? PER_RESOLUTION : [...PER_RESOLUTION, n].sort((a, b) => a - b);
  return (
    <Block title="Entries per resolution" note="The best of each resolution stay; the rest are left out">
      <div data-search-target="results-per-resolution" className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <label htmlFor="per-resolution" className="font-semibold">
          Show at most
        </label>
        <select
          id="per-resolution"
          value={n === undefined ? '' : String(n)}
          onChange={(e) =>
            edit((d) => {
              const { maxStreamsPerResolution: _, ...rest } = d;
              return e.target.value === '' ? rest : { ...rest, maxStreamsPerResolution: Number(e.target.value) };
            })
          }
          className="h-9 min-w-0 cursor-pointer rounded-sm border border-border-strong bg-surface px-3 text-text tabular-nums"
        >
          <option value="">No limit</option>
          {choices.map((c) => (
            <option key={c} value={String(c)}>
              {c} per resolution
            </option>
          ))}
        </select>
      </div>
    </Block>
  );
}
