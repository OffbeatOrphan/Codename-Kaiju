// The Indexers page's table: failing first, each indexer with its state in words, today's use of
// its limits as the indexer reports it, what Kaiju Search asks it by, an on/off switch that saves at once and says
// Saved, its place, Main or a Backup (asked only when those before it find nothing sure), and Edit / Remove. A failing indexer's row adds its message and "Update API key";
// one that refused its key Retry too; one that rests says why and for how long, with Try now. Removing leaves a row saying
// "Removed <name>." with Undo in its place, never an "Are you sure?" box.
import { useId, useRef, useState } from 'react';
import { Switch } from '@base-ui/react/switch';
import { Meter } from '@base-ui/react/meter';
import { ChevronDown, CircleCheck, CircleX, LoaderCircle } from 'lucide-react';
import { Button, StateLine } from '@/components/form';
import { row } from '@/components/layout';
import { cn } from '@/lib/utils';
import type { IndexerRow, Usage } from './api';

/** One column template for the header and every row: name (with Edit and Remove under it), state, used today, on. */
export const cols = 'md:grid-cols-[minmax(0,1fr)_120px_148px_68px]';
const rowGrid = cn(row, 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 md:items-start', cols);
const muted = 'text-[13px] text-text-muted';

export function ago(iso: string | undefined, now: number): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'Just now';
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

/** How long a rest lasts yet, in words. */
export function left(until: string, now: number): string {
  const m = Math.ceil((Date.parse(until) - now) / 60_000);
  if (m <= 1) return 'Under a minute left';
  if (m < 120) return `${m} min left`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h left` : `${Math.round(h / 24)} days left`;
}

const clock = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function Meterline({ label, used, max }: { label: string; used?: number; max?: number }) {
  if (used === undefined) return null;
  return (
    <Meter.Root
      value={used}
      max={max ?? Math.max(used, 1)}
      aria-valuetext={max ? `${used} of ${max}` : `${used}, no limit reported`}
      className="flex flex-col gap-1"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[13px] leading-tight">
        <Meter.Label className="whitespace-nowrap text-text-muted">{label}</Meter.Label>
        <span className="whitespace-nowrap tabular-nums">
          <strong className="font-semibold">{used.toLocaleString('en-US')}</strong>
          {max !== undefined && <span className="text-text-muted"> / {max.toLocaleString('en-US')}</span>}
        </span>
      </div>
      {max !== undefined && max > 0 && (
        <Meter.Track className="h-1 overflow-hidden rounded-full bg-sunken">
          <Meter.Indicator className={cn('h-full rounded-full', used / max > 0.8 ? 'bg-warn' : 'bg-accent-text')} />
        </Meter.Track>
      )}
    </Meter.Root>
  );
}

function UsedToday({ ix }: { ix: IndexerRow }) {
  if (!ix.enabled) return <span className={muted}>None</span>;
  const u: Usage | undefined = ix.usage;
  const reset = ix.lastReset && <span className={muted}>Last reset observed {clock.format(Date.parse(ix.lastReset))}</span>;
  if (!u || (u.searches === undefined && u.downloads === undefined)) {
    return (
      <>
        <span className={muted}>Not reported</span>
        {reset}
      </>
    );
  }
  return (
    <>
      <Meterline label="Downloads" used={u.downloads} max={u.downloadsMax} />
      <Meterline label="Searches" used={u.searches} max={u.searchesMax} />
      {reset}
    </>
  );
}

type Saving = { phase: 'idle' } | { phase: 'busy' } | { phase: 'saved' } | { phase: 'failed'; why: string };

/** The row's switch: it moves only when the save comes back, and says Saved beside it (or why not, under the row). */
function OnSwitch({ ix, save, saving }: { ix: IndexerRow; save: (on: boolean) => void; saving: Saving }) {
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <span className="inline-flex items-center gap-2 text-[13px] font-medium text-text-muted">
        <Switch.Root
          checked={ix.enabled}
          disabled={saving.phase === 'busy'}
          onCheckedChange={save}
          aria-label={`Use ${ix.name}`}
          className="relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border border-border-strong bg-sunken transition-colors duration-100 ease-out data-[checked]:border-accent-text data-[checked]:bg-accent data-[disabled]:cursor-wait"
        >
          <Switch.Thumb className="block size-[18px] translate-x-[2px] rounded-full bg-surface transition-transform duration-100 ease-out data-[checked]:translate-x-[18px] data-[checked]:bg-on-accent" />
        </Switch.Root>
        <span aria-hidden>{ix.enabled ? 'On' : 'Off'}</span>
      </span>
      <span role="status" aria-live="polite" className="inline-flex min-h-5 items-center text-[13px] font-medium">
        {saving.phase === 'busy' && (
          <span className="inline-flex items-center gap-1.5 text-text-muted">
            <LoaderCircle aria-hidden size={14} className="animate-spin" />
            Saving…
          </span>
        )}
        {saving.phase === 'saved' && (
          <span className="inline-flex items-center gap-1.5 text-ok">
            <CircleCheck aria-hidden size={14} strokeWidth={2.25} />
            Saved
          </span>
        )}
        {saving.phase === 'failed' && (
          <span className="inline-flex items-center gap-1.5 text-danger">
            <CircleX aria-hidden size={14} strokeWidth={2.25} />
            Not saved
          </span>
        )}
      </span>
    </span>
  );
}

/** The places an indexer can be given: Main (0), then a Backup for each other indexer, at least one, and any higher one in use. */
export function backupPlaces(indexers: IndexerRow[]): number[] {
  const most = Math.max(1, indexers.length - 1);
  const higher = new Set(indexers.map((i) => i.backupPlace).filter((p) => p > most));
  return [...Array(most + 1).keys(), ...[...higher].sort((a, b) => a - b)];
}

/** The row's place among the backups: Main, Backup 1, Backup 2 and so on; several indexers can share one. It saves at
 *  once and says Saved beside it, or why not. It stays usable while it saves, so that the arrow keys can go past a
 *  place: the last one chosen is saved last. */
function PlaceChoice({ ix, places, onBackup }: { ix: IndexerRow; places: number[]; onBackup: (place: number) => Promise<string | null> }) {
  const id = useId();
  const [saving, setSaving] = useState<Saving>({ phase: 'idle' });
  /** What was chosen, until the table has it. */
  const [chosen, setChosen] = useState<number | null>(null);
  const next = useRef<number | null>(null);
  const save = async (place: number) => {
    setChosen(place);
    next.current = place;
    if (saving.phase === 'busy') return; // the save under way takes it next
    setSaving({ phase: 'busy' });
    let why: string | null = null;
    while (next.current !== null) {
      const now: number = next.current;
      next.current = null;
      why = await onBackup(now);
    }
    setChosen(null);
    setSaving(why ? { phase: 'failed', why } : { phase: 'saved' });
  };
  return (
    <div className="mt-1 flex flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-text-muted">
        <label htmlFor={id}>
          Use as<span className="sr-only"> ({ix.name})</span>
        </label>
        <span className="relative inline-flex">
          <select
            id={id}
            value={chosen ?? ix.backupPlace}
            onChange={(e) => void save(Number(e.target.value))}
            aria-describedby={ix.backupPlace > 0 ? `${id}-note` : undefined}
            className="h-8 cursor-pointer appearance-none rounded-sm border border-border-strong bg-surface pr-8 pl-3 text-[14px] text-text"
          >
            {places.map((p) => (
              <option key={p} value={p}>
                {p === 0 ? 'Main' : `Backup ${p}`}
              </option>
            ))}
          </select>
          <ChevronDown aria-hidden size={16} className="pointer-events-none absolute top-2 right-2" />
        </span>
        <span role="status" aria-live="polite" className="inline-flex items-center">
          {saving.phase === 'busy' && (
            <span className="inline-flex items-center gap-1.5">
              <LoaderCircle aria-hidden size={14} className="animate-spin" />
              Saving…
            </span>
          )}
          {saving.phase === 'saved' && (
            <span className="inline-flex items-center gap-1.5 text-ok">
              <CircleCheck aria-hidden size={14} strokeWidth={2.25} />
              Saved
            </span>
          )}
          {saving.phase === 'failed' && (
            <span className="inline-flex items-center gap-1.5 text-danger">
              <CircleX aria-hidden size={14} strokeWidth={2.25} />
              Not saved: {saving.why}
            </span>
          )}
        </span>
      </span>
      {ix.backupPlace > 0 && (
        <span id={`${id}-note`} className={muted}>
          {/* Named by number, not "before it": the table lists failing ones first. */}
          Asked only when your main indexers{ix.backupPlace > 1 && ' and lower backups'} find nothing sure
        </span>
      )}
    </div>
  );
}

type Tried = { phase: 'idle' } | { phase: 'busy' } | { phase: 'done'; ok: boolean; text: string };

/** Under a row that rests or whose key was refused: why, in a sentence, and its button, Try now or Retry. What the test
 *  search found stays after the row is open again. */
function HeldBack({ ix, tried, onTry, onEdit }: { ix: IndexerRow; tried: Tried; onTry: () => void; onEdit: () => void }) {
  const { resting, keyRefused, message } = ix.state;
  if (!resting && !keyRefused && tried.phase === 'idle') return null;
  const why = keyRefused ? `${message.replace(/[.!?]+$/, '')}. It is not asked again until you save a new key or click Retry.`
    : resting?.own ? `${message}. You can change it in Edit, under Rate limits.`
    : resting && !resting.until ? `${message}. The next ${resting.only === 'grab' ? 'download' : 'search'} shows whether it is open again.`
    : `${message}.`;
  return (
    <div className="col-span-full flex flex-col gap-2">
      {(resting || keyRefused) && (
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <p className={cn('m-0 min-w-0 break-words', keyRefused ? 'font-medium text-danger' : 'text-text-muted')}>{why}</p>
          <span className="flex shrink-0 flex-wrap gap-2">
            {keyRefused && (
              <Button kind="primary" onClick={onEdit}>
                Update API key<span className="sr-only"> of {ix.name}</span>
              </Button>
            )}
            {!resting?.own && (
              <Button kind="secondary" onClick={onTry} disabled={tried.phase === 'busy'}>
                {keyRefused ? 'Retry' : 'Try now'}
                <span className="sr-only"> {ix.name}</span>
              </Button>
            )}
          </span>
        </div>
      )}
      <div role="status" aria-live="polite" className="empty:hidden">
        {tried.phase === 'busy' && <StateLine tone="checking">Sending a test search…</StateLine>}
        {tried.phase === 'done' && <StateLine tone={tried.ok ? 'ok' : 'danger'}>{tried.text}</StateLine>}
      </div>
    </div>
  );
}

export function IndexerItem({
  ix, now, places, onSwitch, onBackup, onTry, onEdit, onRemove,
}: {
  ix: IndexerRow;
  now: number;
  /** What its place can be (`backupPlaces`). */
  places: number[];
  /** Saves on or off; resolves with the failure in words, or null when saved. */
  onSwitch: (on: boolean) => Promise<string | null>;
  /** Saves its place among the backups; resolves as onSwitch does. */
  onBackup: (place: number) => Promise<string | null>;
  /** Sends one test search; resolves with what came of it, once the table was read again. */
  onTry: () => Promise<{ ok: boolean; message: string }>;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const [saving, setSaving] = useState<Saving>({ phase: 'idle' });
  const [tried, setTried] = useState<Tried>({ phase: 'idle' });
  const heading = useRef<HTMLHeadingElement>(null);
  const { resting, keyRefused } = ix.state;
  const failing = ix.state.tone === 'danger';
  const tryIt = async () => {
    setTried({ phase: 'busy' });
    const r = await onTry();
    setTried({ phase: 'done', ok: r.ok, text: r.message });
    // The button goes when the indexer is open again.
    if (r.ok) heading.current?.focus();
  };
  const save = async (on: boolean) => {
    setSaving({ phase: 'busy' });
    const why = await onSwitch(on);
    setSaving(why ? { phase: 'failed', why } : { phase: 'saved' });
  };
  const words = !ix.enabled ? 'Off' : keyRefused ? 'Key refused' : failing ? 'Failing' : resting ? 'Resting' : ix.state.message;
  return (
    // On the light danger-soft the usual control edge is only 2.88:1, so this row's controls take a darker one.
    <li className={cn(rowGrid, failing && 'bg-danger-soft not-dark:[--border-strong:var(--text-muted)]')}>
      <div className="min-w-0">
        <h3
          ref={heading}
          tabIndex={-1}
          data-search-target={`indexer-${ix.name}`}
          className={cn('m-0 text-[14px] leading-5 font-semibold break-words outline-none', !ix.enabled && 'text-text-muted')}
        >
          {ix.name}
        </h3>
        <p className={cn('m-0 break-words', muted)}>
          {ix.host}
        </p>
        <p className={cn('m-0', muted)}>{ix.askedBy}</p>
        <PlaceChoice ix={ix} places={places} onBackup={onBackup} />
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
          <Button kind="quiet" onClick={onEdit}>
            Edit<span className="sr-only"> {ix.name}</span>
          </Button>
          <Button kind="quiet" onClick={onRemove}>
            Remove<span className="sr-only"> {ix.name}</span>
          </Button>
        </div>
      </div>
      <div className="col-start-2 row-start-1 justify-self-end md:hidden">
        <OnSwitch ix={ix} save={save} saving={saving} />
      </div>
      <div className="col-span-2 flex flex-col gap-0.5 md:col-span-1">
        <StateLine tone={ix.enabled ? ix.state.tone : 'off'}>{words}</StateLine>
        {resting?.only && <span className={muted}>{resting.only === 'grab' ? 'Downloads only' : 'Searches only'}</span>}
        {resting ? resting.until && <span className={muted}>{left(resting.until, now)}</span>
          : <span className={muted}>{!ix.enabled ? 'Search skips it' : keyRefused ? 'Not asked' : ago(ix.state.checkedAt, now)}</span>}
      </div>
      <div className="col-span-2 flex flex-col gap-2 md:col-span-1">
        <UsedToday ix={ix} />
      </div>
      <div className="hidden md:block">
        <OnSwitch ix={ix} save={save} saving={saving} />
      </div>
      {saving.phase === 'failed' && (
        <p role="alert" className="col-span-full m-0 text-[13px] font-medium text-danger">
          Not saved: {saving.why}
        </p>
      )}
      {ix.enabled && <HeldBack ix={ix} tried={tried} onTry={() => void tryIt()} onEdit={onEdit} />}
      {failing && !keyRefused && ix.enabled && (
        <div className="col-span-full flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <p className="m-0 font-medium break-words text-danger">{/[.!?]$/.test(ix.state.message) ? ix.state.message : `${ix.state.message}.`}</p>
          <Button kind="primary" onClick={onEdit} className="self-start md:self-auto">
            Update API key<span className="sr-only"> of {ix.name}</span>
          </Button>
        </div>
      )}
    </li>
  );
}

/** A removed indexer's place in the table, with Undo until the page is left. */
export function RemovedItem({ name, undo, onUndo, busy, error }: { name: string; undo: string; onUndo: () => void; busy: boolean; error?: string }) {
  return (
    <li data-undo={undo} className={cn(row, 'flex flex-wrap items-center gap-x-4 gap-y-1')}>
      <span role="status" className="min-w-0 break-words">
        Removed {name}.
      </span>
      <Button kind="quiet" onClick={onUndo} disabled={busy}>
        Undo<span className="sr-only"> removing {name}</span>
      </Button>
      {error && <span className="basis-full text-[13px] font-medium text-danger">{error}</span>}
    </li>
  );
}
