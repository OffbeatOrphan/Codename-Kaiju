// The Indexers page. Main column: your indexers, failing first, then the
// title lookups (TMDB, and TVDB with its PIN). Rail: Add indexer (setup's preset search and manual entry) level
// with the table, and the Survey's switch under it. Below 1280px it is one column.
// Codename: Kaiju searches only the indexers added here.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { Block, PageHead, row } from '@/components/layout';
import { Button, StateLine, type Tone } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { AddIndexer } from '@/indexers/AddIndexer';
import { setFailingIndexers } from '@/indexers/failing';
import { cn } from '@/lib/utils';
import { loadTable, removeIndexer, restoreIndexer, saveBackupPlace, switchIndexer, tryIndexer, type IndexerRow, type IndexerTable, type RateLimits } from './api';
import { IndexerItem, RemovedItem, backupPlaces, cols } from './IndexerList';
import { EditDialog, LookupDialog } from './Dialogs';
import { SurveyBox } from './Survey';

type Load = { phase: 'loading' } | { phase: 'ready'; table: IndexerTable } | { phase: 'failed'; error: string; signedOut: boolean };
type Removed = { name: string; undo: string; at: number; busy: boolean; error?: string };

function Indexers({
  load, now, removed, removeError, onSwitch, onBackup, onTry, onEdit, onRemove, onUndo,
}: {
  load: Load;
  now: number;
  removed: Removed[];
  /** Why the last Remove didn't happen, in words. */
  removeError: string | null;
  onSwitch: (ix: IndexerRow, on: boolean) => Promise<string | null>;
  onBackup: (ix: IndexerRow, place: number) => Promise<string | null>;
  onTry: (ix: IndexerRow) => Promise<{ ok: boolean; message: string }>;
  onEdit: (ix: IndexerRow) => void;
  onRemove: (ix: IndexerRow) => void;
  onUndo: (r: Removed) => void;
}) {
  const table = load.phase === 'ready' ? load.table : null;
  return (
    <Block title="Your indexers" note={table && table.indexers.length > 0 ? 'Failing first' : undefined} className="xl:col-start-1 xl:row-start-1">
      <div aria-hidden className={cn('hidden gap-x-4 border-b border-border bg-raised px-4 py-2 text-[13px] font-semibold text-text-muted md:grid', cols)}>
        <span>Indexer</span>
        <span>State</span>
        <span>Used today</span>
        <span>On</span>
      </div>
      {load.phase === 'loading' && (
        <div role="status" className={row}>
          <StateLine tone="checking">Checking each indexer…</StateLine>
        </div>
      )}
      {load.phase === 'failed' && !load.signedOut && (
        <div role="alert" className={row}>
          <StateLine tone="danger">Couldn’t read your indexers: {load.error}</StateLine>
        </div>
      )}
      {removeError && (
        <div role="alert" className={row}>
          <StateLine tone="danger">Not removed: {removeError}</StateLine>
        </div>
      )}
      {table && table.indexers.length === 0 && removed.length === 0 && (
        <p className={cn(row, 'm-0 text-text-muted')}>No indexers yet. Pick yours under Add indexer; a test search runs before it is added.</p>
      )}
      {table && (table.indexers.length > 0 || removed.length > 0) && (
        <ul aria-label="Your indexers" className="m-0 list-none p-0">
          {table.indexers.map((ix) => (
            <IndexerItem
              key={ix.name}
              ix={ix}
              now={now}
              onSwitch={(on) => onSwitch(ix, on)}
              places={backupPlaces(table.indexers)}
              onBackup={(place) => onBackup(ix, place)}
              onTry={() => onTry(ix)}
              onEdit={() => onEdit(ix)}
              onRemove={() => onRemove(ix)}
            />
          ))}
          {removed.map((r) => (
            <RemovedItem key={r.undo} undo={r.undo} name={r.name} busy={r.busy} error={r.error} onUndo={() => onUndo(r)} />
          ))}
        </ul>
      )}
    </Block>
  );
}

const lookRow = cn(row, 'grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[128px_minmax(0,1fr)_auto] sm:items-start');

function TitleLookups({ table, onOpen }: { table: IndexerTable | null; onOpen: (which: 'tmdb' | 'tvdb') => void }) {
  const l = table?.lookups;
  const items: { k: 'tmdb' | 'tvdb'; name: string; tone: Tone; text: string; sub: string; action: string; target: string }[] = [
    {
      k: 'tmdb', name: 'TMDB', target: 'tmdb-key',
      tone: !l ? 'checking' : l.tmdb === 'ok' ? 'ok' : 'danger',
      text: !l ? 'Checking…' : l.tmdb === 'ok' ? 'Key works' : l.tmdb === 'off' ? 'No key yet' : 'Key not working',
      sub: l?.tmdb === 'danger' ? 'Copy the long API Read Access Token again.' : 'Needed',
      action: l?.tmdb === 'off' ? 'Add key' : 'Change key',
    },
    {
      k: 'tvdb', name: 'TVDB', target: 'tvdb-key',
      tone: !l ? 'checking' : l.tvdb === 'ok' ? 'ok' : l.tvdb === 'off' ? 'off' : 'danger',
      text: !l ? 'Checking…' : l.tvdb === 'ok' ? 'Key works' : l.tvdb === 'off' ? 'Not set' : 'Key not working',
      sub: l?.tvdb === 'danger' ? 'Check the key, and the PIN for a subscriber key.' : 'Optional: finds more TV releases',
      action: l?.tvdb === 'off' ? 'Set up TVDB' : 'Change key',
    },
  ];
  return (
    <Block title="Finding titles" note="Title to the IDs indexers search by" className="xl:col-start-1 xl:row-start-2">
      <ul className="m-0 list-none p-0">
        {items.map((r) => (
          <li key={r.k} className={lookRow}>
            <h3 className="m-0 text-[14px] leading-6 font-semibold">{r.name}</h3>
            <span className="flex min-w-0 flex-col gap-0.5">
              <StateLine tone={r.tone}>{r.text}</StateLine>
              <span className="text-[13px] text-text-muted">{r.sub}</span>
            </span>
            <Button kind="quiet" data-search-target={r.target} onClick={() => onOpen(r.k)} className="justify-self-start sm:justify-self-end">
              {r.action}
              <span className="sr-only"> for {r.name}</span>
            </Button>
          </li>
        ))}
      </ul>
    </Block>
  );
}

function AddPanel({ onAdded }: { onAdded: () => void }) {
  const [round, setRound] = useState(0);
  const [last, setLast] = useState('');
  return (
    <Block title="Add indexer" note="Pick yours, paste its key" className="xl:col-start-2 xl:row-start-1">
      <div className="flex flex-col gap-3 p-4 [&_form>:last-child]:-mx-4 [&_form>:last-child]:-mb-4">
        <div role="status" aria-live="polite" className="empty:hidden">
          {last && <StateLine tone="ok">{last}</StateLine>}
        </div>
        <AddIndexer
          key={round}
          autoFocus={round > 0}
          onAdded={(message) => {
            setLast(message);
            setRound((n) => n + 1);
            onAdded();
          }}
        />
      </div>
    </Block>
  );
}

/**
 * The indexer whose Rate limits the search box asked for, until `taken` is called. The search box forgets a landing at
 * once, before the table has loaded, so the page keeps it; a key or a click meanwhile means the viewer has moved on.
 */
function useLimitsLanding(): { wanted: string | null; taken: () => void } {
  const location = useLocation();
  const [wanted, setWanted] = useState<string | null>(null);
  const taken = useCallback(() => setWanted(null), []);
  useEffect(() => {
    const target = (location.state as { searchTarget?: string | null } | null)?.searchTarget;
    if (target?.startsWith('rate-limits-')) setWanted(target.slice('rate-limits-'.length));
  }, [location.key, location.state]);
  useEffect(() => {
    if (wanted === null) return;
    window.addEventListener('keydown', taken, true);
    window.addEventListener('pointerdown', taken, true);
    return () => {
      window.removeEventListener('keydown', taken, true);
      window.removeEventListener('pointerdown', taken, true);
    };
  }, [wanted, taken]);
  return { wanted, taken };
}

export function IndexersPage() {
  const { status } = useAuth();
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [now, setNow] = useState(() => Date.now());
  const [removed, setRemoved] = useState<Removed[]>([]);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [editing, setEditing] = useState<IndexerRow | null>(null);
  const [atLimits, setAtLimits] = useState(false);
  const landing = useLimitsLanding();
  const [lookup, setLookup] = useState<'tmdb' | 'tvdb' | null>(null);
  const live = useRef(true);

  /** The latest read of the table: an earlier one that answers after it is older news. */
  const reads = useRef(0);
  const reload = useCallback(async (fresh = false) => {
    const read = ++reads.current;
    const t = await loadTable(fresh);
    if (!live.current || read !== reads.current) return;
    if ('error' in t) setLoad({ phase: 'failed', error: t.error, signedOut: t.signedOut });
    else {
      setLoad({ phase: 'ready', table: t });
      setFailingIndexers(t.failing);
    }
    setNow(Date.now());
  }, []);

  useEffect(() => {
    live.current = true;
    if (status === 'login_required') setLoad({ phase: 'failed', error: 'Not signed in', signedOut: true });
    if (status === 'setup_required') setLoad({ phase: 'failed', error: 'Codename: Kaiju isn’t set up yet. Start with Setup.', signedOut: false });
    if (status === 'authenticated') void reload();
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      live.current = false;
      window.clearInterval(tick);
    };
  }, [status, reload]);

  const openEdit = (ix: IndexerRow, limits = false) => {
    setAtLimits(limits);
    setEditing(ix);
  };

  // The row has the new limits at once: Edit opened again before the table is read shows them.
  const onLimitsSaved = (name: string, rateLimits: RateLimits) => {
    setLoad((l) => (l.phase !== 'ready' ? l
      : { ...l, table: { ...l.table, indexers: l.table.indexers.map((i) => (i.name === name ? { ...i, rateLimits } : i)) } }));
    void reload();
  };

  const onSwitch = async (ix: IndexerRow, on: boolean) => {
    const r = await switchIndexer(ix.name, on);
    if (!r.ok) return r.message;
    await reload();
    return null;
  };

  const onBackup = async (ix: IndexerRow, place: number) => {
    const r = await saveBackupPlace(ix.name, place);
    if (!r.ok) return r.message;
    await reload();
    return null;
  };

  const onTry = async (ix: IndexerRow) => {
    const r = await tryIndexer(ix.name);
    await reload();
    return r;
  };

  const onRemove = async (ix: IndexerRow) => {
    setRemoveError(null);
    const r = await removeIndexer(ix.name);
    if (!r.ok || !r.undo) {
      // Said in words, and the table read again: it may have changed elsewhere (removed in another tab).
      setRemoveError(r.message ?? `Codename: Kaiju didn't remove ${ix.name}. Try again.`);
      return void reload();
    }
    setRemoved((list) => [...list, { name: ix.name, undo: r.undo!, at: Date.now(), busy: false }]);
    await reload();
    // The row and its buttons are gone: focus goes to its Undo.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-undo="${CSS.escape(r.undo!)}"] button`)?.focus());
  };

  const onUndo = async (rm: Removed) => {
    setRemoved((list) => list.map((x) => (x.undo === rm.undo ? { ...x, busy: true } : x)));
    const r = await restoreIndexer(rm.undo);
    if (!r.ok) return setRemoved((list) => list.map((x) => (x.undo === rm.undo ? { ...x, busy: false, error: r.message } : x)));
    setRemoved((list) => list.filter((x) => x.undo !== rm.undo));
    await reload();
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-search-target="indexer-${CSS.escape(rm.name)}"]`)?.focus());
  };

  const table = load.phase === 'ready' ? load.table : null;
  // The first rest to end makes the table old: it is read again then. One that ends later than in an hour is not waited for.
  const nextEnd = Math.min(...(table?.indexers ?? []).flatMap((i) => (i.enabled && i.state.resting?.until ? [Date.parse(i.state.resting.until)] : [])));
  useEffect(() => {
    const ms = nextEnd - Date.now();
    if (!(ms < 3_600_000)) return;
    const timer = window.setTimeout(() => void reload(), Math.max(1_000, ms + 500));
    return () => window.clearTimeout(timer);
  }, [nextEnd, reload]);
  useEffect(() => {
    if (landing.wanted === null || !table) return;
    const ix = table.indexers.find((i) => i.name === landing.wanted);
    landing.taken();
    if (ix) openEdit(ix, true);
  }, [landing, table]);
  const signedOut = load.phase === 'failed' && load.signedOut;
  return (
    <div className="flex flex-col gap-6">
      <PageHead
        title="Indexers"
        sub={table ? table.summary : load.phase === 'loading' ? 'Checking each indexer…' : 'Where Codename: Kaiju searches for releases.'}
      />
      {signedOut ? (
        <Block title="Sign in" note="The login made when Codename: Kaiju was set up" className="max-w-[640px]">
          <SignInForm />
        </Block>
      ) : (
        <div className="grid grid-cols-1 gap-y-8 xl:grid-cols-[minmax(0,1fr)_320px] xl:grid-rows-[auto_auto] xl:gap-x-10">
          <Indexers
            load={load}
            now={now}
            removed={removed}
            removeError={removeError}
            onSwitch={onSwitch}
            onBackup={onBackup}
            onTry={onTry}
            onEdit={(ix) => openEdit(ix)}
            onRemove={(ix) => void onRemove(ix)}
            onUndo={(r) => void onUndo(r)}
          />
          <TitleLookups table={table} onOpen={setLookup} />
          <AddPanel onAdded={() => void reload()} />
          {status === 'authenticated' && <SurveyBox />}
        </div>
      )}
      <EditDialog
        ix={editing}
        atLimits={atLimits}
        onClose={() => setEditing(null)}
        onSaved={() => void reload(true)}
        onLimitsSaved={onLimitsSaved}
      />
      <LookupDialog which={lookup} onClose={() => setLookup(null)} onSaved={() => void reload(true)} />
    </div>
  );
}
