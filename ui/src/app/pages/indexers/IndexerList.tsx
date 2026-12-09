// The Indexers page's table: failing first, each indexer with its state in words, today's use of
// its limits as the indexer reports it, what Kaiju Search asks it by, an on/off switch that saves at once and says
// Saved, a Backup switch (asked only when the others find nothing sure), and Edit / Remove. A failing indexer's row adds its message and "Update API key". Removing leaves a row saying
// "Removed <name>." with Undo in its place, never an "Are you sure?" box.
import { useState } from 'react';
import { Switch } from '@base-ui/react/switch';
import { Meter } from '@base-ui/react/meter';
import { CircleCheck, CircleX, LoaderCircle } from 'lucide-react';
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
  if (!u || (u.searches === undefined && u.downloads === undefined)) return <span className={muted}>Not reported</span>;
  return (
    <>
      <Meterline label="Downloads" used={u.downloads} max={u.downloadsMax} />
      <Meterline label="Searches" used={u.searches} max={u.searchesMax} />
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

/** The Backup switch: a backup indexer is asked for a title only when the others found nothing sure.
 *  It saves at once and says Saved beside it, or why not. */
function BackupSwitch({ ix, onBackup }: { ix: IndexerRow; onBackup: (on: boolean) => Promise<string | null> }) {
  const [saving, setSaving] = useState<Saving>({ phase: 'idle' });
  const save = async (on: boolean) => {
    setSaving({ phase: 'busy' });
    const why = await onBackup(on);
    setSaving(why ? { phase: 'failed', why } : { phase: 'saved' });
  };
  return (
    <div className="mt-1 flex flex-col gap-0.5">
      <span className="inline-flex flex-wrap items-center gap-2 text-[13px] font-medium text-text-muted">
        <Switch.Root
          checked={ix.backup}
          disabled={saving.phase === 'busy'}
          onCheckedChange={save}
          aria-label={`${ix.name} as a backup`}
          className="relative inline-flex h-5 w-8 shrink-0 cursor-pointer items-center rounded-full border border-border-strong bg-sunken transition-colors duration-100 ease-out data-[checked]:border-accent-text data-[checked]:bg-accent data-[disabled]:cursor-wait"
        >
          <Switch.Thumb className="block size-[14px] translate-x-[2px] rounded-full bg-surface transition-transform duration-100 ease-out data-[checked]:translate-x-[14px] data-[checked]:bg-on-accent" />
        </Switch.Root>
        <span aria-hidden>Backup</span>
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
      {ix.backup && <span className={muted}>Asked only when your other indexers find nothing sure</span>}
    </div>
  );
}

export function IndexerItem({
  ix, now, onSwitch, onBackup, onEdit, onRemove,
}: {
  ix: IndexerRow;
  now: number;
  /** Saves on or off; resolves with the failure in words, or null when saved. */
  onSwitch: (on: boolean) => Promise<string | null>;
  /** Saves the Backup switch; resolves as onSwitch does. */
  onBackup: (on: boolean) => Promise<string | null>;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const [saving, setSaving] = useState<Saving>({ phase: 'idle' });
  const failing = ix.state.tone === 'danger';
  const save = async (on: boolean) => {
    setSaving({ phase: 'busy' });
    const why = await onSwitch(on);
    setSaving(why ? { phase: 'failed', why } : { phase: 'saved' });
  };
  const words = !ix.enabled ? 'Off' : failing ? 'Failing' : ix.state.message;
  return (
    // On the light danger-soft the usual control edge is only 2.88:1, so this row's controls take a darker one.
    <li className={cn(rowGrid, failing && 'bg-danger-soft not-dark:[--border-strong:var(--text-muted)]')}>
      <div className="min-w-0">
        <h3
          tabIndex={-1}
          data-search-target={`indexer-${ix.name}`}
          className={cn('m-0 text-[14px] leading-5 font-semibold break-words outline-none', !ix.enabled && 'text-text-muted')}
        >
          {ix.name}
        </h3>
        <p className={cn('m-0 break-words', muted)}>
          {ix.host}
          {ix.viaProxy && ', through the proxy'}
        </p>
        <p className={cn('m-0', muted)}>{ix.askedBy}</p>
        <BackupSwitch ix={ix} onBackup={onBackup} />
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
        <span className={muted}>{ix.enabled ? ago(ix.state.checkedAt, now) : 'Search skips it'}</span>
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
      {failing && ix.enabled && (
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
