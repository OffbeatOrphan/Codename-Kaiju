// The Status page: the verdict strip with its one action, then Connections, Recent
// plays and Caches in the main column, and Today and Codename: Kaiju in the rail, each rail block level with the main block beside
// it. Below 1280px everything is one column (a phone opens on Status). Loading, signed out and error each say in words
// what is going on.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CircleAlert, CircleCheck, CircleX, LoaderCircle, RotateCw } from 'lucide-react';
import { Block, PageHead, row } from '@/components/layout';
import { Button, StateLine, type Tone as StateTone } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { cn } from '@/lib/utils';
import { TvLinkWarning } from '@/pages/install/AddressWarning';
import { Dialog } from '@/components/Dialog';
import { SavingSwitch } from '@/components/SavingSwitch';
import { getSurvey } from '@/pages/indexers/api';
import { CallError, clearCache, clearHistory, getCaches, getDetailedLog, getStatus, saveDetailedLog, type CacheName, type CachesHeld, type PlayRecord, type StatusData, type Verdict } from './api';

const primary =
  'inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-sm bg-accent px-3 text-[14px] font-semibold text-on-accent no-underline hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-45';
const quiet =
  'inline-flex min-h-6 shrink-0 items-center gap-1.5 bg-transparent p-0 text-[14px] font-semibold text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer border-0';

/** Main tables: a 128px label column, then the state, then the action at the right end. */
const mainRow = cn(row, 'grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-[128px_minmax(0,1fr)_auto] sm:items-start');
/** A cache's row: as a main row, but on a phone its button stands beside the name. */
const cacheRow = cn(row, 'grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-6 gap-y-1 sm:grid-cols-[128px_minmax(0,1fr)_auto]');
const cacheWords = 'col-span-2 row-start-2 flex min-w-0 flex-col gap-0.5 sm:col-span-1 sm:col-start-2 sm:row-start-1';
/** Rail rows: words on the left, the value or action at the right end. */
const railRow = cn(row, 'flex items-start justify-between gap-4');
const list = 'm-0 list-none p-0';

/** No login made yet: a fresh install. */
const SETUP_REQUIRED = 'setup-required';

type Load = { phase: 'loading' } | { phase: 'ready'; data: StatusData } | { phase: 'failed'; error: CallError };

function ago(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

/** When a play was: its time today, "Yesterday", or its date. */
function when(iso: string, now: number): string {
  const d = new Date(iso);
  const today = new Date(now);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(today) - day(d)) / 86_400_000);
  if (diff === 0) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

const seconds = (s: number) => `${s.toFixed(1)} s`;

function Strip({ verdict, checking, onCheck }: { verdict: Verdict | 'loading' | { error: CallError }; checking: boolean; onCheck: () => void }) {
  let tone: 'ok' | 'warn' | 'danger' | 'checking';
  let text: string;
  let reason: ReactNode;
  let action: ReactNode = null;
  const check = (label: string) => (
    <button type="button" className={cn(primary, 'cursor-pointer border-0')} onClick={onCheck} disabled={checking}>
      <RotateCw aria-hidden size={15} className={checking ? 'animate-spin' : ''} />
      {checking ? 'Checking…' : label}
    </button>
  );
  if (verdict === 'loading') {
    tone = 'checking';
    text = 'Checking…';
    reason = 'Asking what plays the video, your Usenet provider, each indexer and TMDB.';
  } else if ('error' in verdict) {
    if (verdict.error.message === SETUP_REQUIRED) {
      tone = 'warn';
      text = 'Codename: Kaiju is not set up yet.';
      reason = 'Four short steps: create a login, connect, set up your Biome, then install.';
      action = <Link to="/setup/login" className={primary}>Start setup</Link>;
    } else if (verdict.error.signedOut) {
      tone = 'warn';
      text = 'Sign in to see Status.';
      reason = 'Status shows Codename: Kaiju\'s connections and plays to its login only.';
    } else {
      tone = 'danger';
      text = 'Status could not be loaded.';
      reason = verdict.error.message;
      action = check('Try again');
    }
  } else {
    tone = verdict.level;
    text = verdict.text;
    reason = verdict.reason;
    const a = verdict.action;
    if (a && 'to' in a) action = <Link to={a.to} className={primary}>{a.label}</Link>;
    else if (a) action = check(a.label);
  }
  const Icon = { ok: CircleCheck, warn: CircleAlert, danger: CircleX, checking: LoaderCircle }[tone];
  const box = { ok: 'border-l-ok bg-ok-soft', warn: 'border-l-warn bg-warn-soft', danger: 'border-l-danger bg-danger-soft', checking: 'border-l-border-strong bg-raised' }[tone];
  const fg = { ok: 'text-ok', warn: 'text-warn', danger: 'text-danger', checking: 'text-text-muted' }[tone];
  const said = { ok: 'All good', warn: 'Needs a look', danger: 'Not working', checking: 'Checking' }[tone];
  return (
    <section aria-label="Verdict" aria-busy={tone === 'checking'} className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-l-4 border-border py-2.5 pr-3 pl-4', box)}>
      <Icon aria-hidden size={20} strokeWidth={2.5} className={cn('shrink-0 self-start mt-0.5 sm:self-center sm:mt-0', fg, tone === 'checking' && 'animate-spin')} />
      <div role="status" aria-live="polite" className="flex min-w-0 flex-[1_1_220px] flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <p className="font-display m-0 text-[17px] leading-6 font-bold">
          <span className="sr-only">{said}: </span>
          {text}
        </p>
        {reason && <span className="min-w-0 text-[13px] text-text-muted">{reason}</span>}
      </div>
      {action && <div className="ml-auto flex gap-2">{action}</div>}
    </section>
  );
}

/** While the Survey is on: why nothing plays, and where it is switched off. Read again with each new status. */
function SurveyLine({ data }: { data: StatusData | null }) {
  const [on, setOn] = useState<boolean>();
  useEffect(() => {
    let here = true;
    void getSurvey().then((v) => here && setOn(v));
    return () => {
      here = false;
    };
  }, [data]);
  if (!on) return null;
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-md border border-l-4 border-border border-l-warn bg-warn-soft py-2.5 pr-3 pl-4">
      <StateLine tone="warn">Survey is on: nothing plays or downloads.</StateLine>
      <Link to="/indexers" state={{ searchTarget: 'survey' }} className={quiet}>Switch Survey off</Link>
    </div>
  );
}

function Two({ top, sub, tone }: { top: ReactNode; sub?: ReactNode; tone?: StateTone }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {tone ? <StateLine tone={tone}>{top}</StateLine> : <span className="font-semibold">{top}</span>}
      {sub && <span className="text-[13px] text-text-muted [overflow-wrap:anywhere]">{sub}</span>}
    </span>
  );
}

/** The rows while their states are awaited: the name of what streams comes with the answer. */
const NAMES = ['Streaming', 'Usenet provider', 'Indexers', 'Finding titles'];

function Connections({ data, now, checking, onCheck }: { data: StatusData | null; now: number; checking: boolean; onCheck: () => void }) {
  const c = data?.connections;
  const rows: { name: string; tone: StateTone; state: string; detail?: string; to?: { label: string; path: string }; }[] = c
    ? [
        { name: c.reactor.label ?? 'Streaming', ...c.reactor },
        { name: 'Usenet provider', ...c.provider, to: c.provider.tone === 'ok' ? undefined : { label: c.provider.tone === 'off' ? 'Add provider' : 'Fix provider', path: '/usenet' } },
        { name: 'Indexers', ...c.indexers, to: c.indexers.tone === 'ok' ? undefined : { label: c.indexers.tone === 'off' ? 'Add an indexer' : 'Open indexers', path: '/indexers' } },
        {
          name: 'Finding titles', ...c.lookups,
          to: c.lookups.tmdb === 'off' ? { label: 'Add TMDB key', path: '/indexers' }
            : c.lookups.tmdb === 'danger' ? { label: 'Update TMDB key', path: '/indexers' }
            : c.lookups.tvdb === 'off' ? { label: 'Set up TVDB', path: '/indexers' }
            : c.lookups.tvdb === 'danger' ? { label: 'Update TVDB key', path: '/indexers' }
            : undefined,
        },
      ]
    : NAMES.map((name) => ({ name, tone: 'checking' as const, state: 'Checking…' }));
  return (
    <Block
      title="Connections"
      note={
        c && (
          <span className="inline-flex flex-wrap items-baseline gap-x-3">
            <span>{checking ? 'Checking…' : `Checked ${ago(c.checkedAt, now)}`}</span>
            <button type="button" data-search-target="check-connections" className={cn(quiet, 'text-[13px]')} onClick={onCheck} disabled={checking}>
              Check again
            </button>
          </span>
        )
      }
      className="xl:col-start-1 xl:row-start-1"
    >
      <ul className={list} aria-busy={!c}>
        {rows.map((r) => (
          <li key={r.name} className={mainRow}>
            <span className="font-semibold">{r.name}</span>
            <Two tone={r.tone} top={r.state} sub={r.detail} />
            <span className="sm:justify-self-end">
              {r.to && (
                <Link to={r.to.path} className={quiet} aria-label={`${r.to.label}, ${r.name}`}>
                  {r.to.label}
                </Link>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Block>
  );
}

function playDetail(p: PlayRecord): string {
  if (p.result === 'failed') return p.reason || 'No Source in the list could play';
  // The title is the release name when Codename: Kaiju did not know the title's own name: then only where it came from.
  const what = p.release && p.release !== p.title ? p.release : '';
  const from = [what, p.indexer ? `${what ? 'from' : 'From'} ${p.indexer}` : ''].filter(Boolean).join(' ') || 'Played';
  return p.failedSources ? `${from}, after ${p.failedSources} ${p.failedSources === 1 ? 'Source' : 'Sources'} failed` : from;
}

/** Why a clearing failed; some of the words given end in a full stop already. */
const notCleared = (e: unknown) => `Not cleared. ${(e as Error).message.replace(/\.$/, '')}.`;

/** Clear history: asks first, then empties the saved plays; the plays on the page go when the answer comes. */
function ClearHistory({ onCleared }: { onCleared: () => void }) {
  const opener = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const close = () => { setAsking(false); setError(undefined); };
  const go = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await clearHistory();
      setDone(r.message.replace(/\.$/, ''));
      setAsking(false);
      onCleared();
    } catch (e) {
      setError(notCleared(e));
    }
    setBusy(false);
  };
  return (
    <div className={cn(row, 'flex items-center justify-between gap-4')}>
      <span role="status" aria-live="polite" className="min-w-0 text-[13px] text-text-muted">
        {done ? <StateLine tone="ok" className="text-[13px]">{done}</StateLine> : 'The saved plays. Your settings and links stay.'}
      </span>
      <button ref={opener} type="button" data-search-target="clear-history" className={quiet} onClick={() => { setDone(undefined); setAsking(true); }}>
        Clear history
      </button>
      <Dialog open={asking} onClose={close} title="Clear the play history?" finalFocus={opener}>
        <div className="flex flex-col gap-3">
          <p className="m-0">Every saved play goes from Recent plays and Today. Your settings and install links stay, and a film that is playing carries on.</p>
          <div className="-mx-6 -mb-5 mt-1 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-raised px-6 py-2.5">
            <Button kind="danger" onClick={go} disabled={busy}>Clear history</Button>
            <Button onClick={close}>Cancel</Button>
            <div role="alert" className="min-w-0 text-[14px]">{error && <StateLine tone="danger">{error}</StateLine>}</div>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

function RecentPlays({ data, now, onCleared }: { data: StatusData | null; now: number; onCleared: () => void }) {
  const plays = data?.plays;
  const failed = plays?.filter((p) => p.result === 'failed').length ?? 0;
  return (
    <Block title="Recent plays" note={plays?.length ? `Newest first${failed ? `, ${failed} did not play` : ''}` : undefined} className="xl:col-start-1 xl:row-start-2">
      {!plays ? (
        <p className={cn(row, 'm-0 flex items-center')} aria-busy>
          <StateLine tone="checking">Loading plays…</StateLine>
        </p>
      ) : plays.length === 0 ? (
        <p className={cn(row, 'm-0 flex items-center text-text-muted')}>Nothing played yet. Choose Pulse Hunt in your player to play a title.</p>
      ) : (
        <ol className={list}>
          {plays.map((p) => (
            <li key={p.at + p.title} className={cn(mainRow, p.result === 'failed' && 'bg-danger-soft')}>
              <span className="text-[13px] leading-5 text-text-muted tabular-nums">{when(p.at, now)}</span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="[overflow-wrap:anywhere]">
                  <span className="font-semibold">{p.title}</span>
                  {p.by === 'try-it' && <span className="text-[13px] whitespace-nowrap text-text-muted"> · Poke the Beast</span>}
                  {p.profile !== undefined && (
                    <span className="text-[13px] text-text-muted">
                      {' · '}
                      {p.profile !== null && <span className="sr-only">Biome </span>}
                      <span className="[overflow-wrap:anywhere]">{p.profile ?? 'A deleted Biome'}</span>
                    </span>
                  )}
                </span>
                <span className={cn('text-[13px] [overflow-wrap:anywhere]', p.result === 'failed' ? 'text-danger' : 'text-text-muted')}>{playDetail(p)}</span>
              </span>
              <span className="sm:justify-self-end">
                {p.result === 'played' ? (
                  <StateLine tone="ok">Played in {seconds(p.seconds ?? 0)}</StateLine>
                ) : (
                  <StateLine tone="danger">Did not play</StateLine>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
      {plays && <ClearHistory onCleared={onCleared} />}
    </Block>
  );
}

function Today({ data }: { data: StatusData | null }) {
  const t = data?.today;
  const items = t
    ? [
        { k: 'Plays', note: 'Started from a player or Poke the Beast', v: String(t.plays) },
        { k: 'Did not play', note: t.failed ? 'See Recent plays for why' : 'None today', v: String(t.failed) },
        { k: 'Time until the video starts', note: 'Median of today\'s plays', v: t.medianSeconds === null ? '–' : seconds(t.medianSeconds) },
      ]
    : null;
  return (
    <Block title="Today" note={t ? 'Since midnight' : undefined} className="xl:col-start-2 xl:row-start-1">
      {!items ? (
        <p className={cn(row, 'm-0 flex items-center')} aria-busy>
          <StateLine tone="checking">Loading…</StateLine>
        </p>
      ) : (
        <dl className="m-0">
          {items.map((x) => (
            <div key={x.k} className={railRow}>
              <dt className="flex min-w-0 flex-col gap-0.5">
                <span className="font-semibold">{x.k}</span>
                <span className="text-[13px] text-text-muted">{x.note}</span>
              </dt>
              <dd className="font-display m-0 text-[20px] leading-6 font-bold tabular-nums">{x.v}</dd>
            </div>
          ))}
        </dl>
      )}
    </Block>
  );
}

/** Field Notes's switch: what the app's log may name. Left out while the setting can't be read (signed out, no answer). */
function DetailedLog() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let here = true;
    getDetailedLog().then((v) => here && setOn(v), () => {});
    return () => {
      here = false;
    };
  }, []);
  if (on === null) return null;
  return (
    <li data-search-target="detailed-log" className={row}>
      <SavingSwitch
        label="Field Notes"
        cost="Writes titles, release names and usernames to the log. Turn it on to find a fault, then off again."
        checked={on}
        save={async (next) => setOn(await saveDetailedLog(next))}
        describedBy="detailed-log-means"
      />
      <p id="detailed-log-means" className="m-0 text-[13px] text-text-muted">
        {on ? 'The log now says what you watch: think before you share it.' : 'The log leaves them out.'} Keys and passwords are never written.
      </p>
    </li>
  );
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** A size in words: "980 KB", "1.2 GB". */
function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  for (; bytes >= 1000 && i < units.length - 1; i++) bytes /= 1024;
  return `${i === 0 || bytes >= 100 ? Math.round(bytes) : Number(bytes.toFixed(1))} ${units[i]}`;
}

/** The caches in the page's order: what each holds, in words, and what clearing it costs. */
const CACHES: { [K in CacheName]: { name: string; holds: (c: NonNullable<CachesHeld[K]>) => string; cost: string } } = {
  video: {
    name: 'Video cache',
    holds: (c) => (c.bytes === null ? 'Size not known' : c.bytes ? `${formatBytes(c.bytes)} on disk` : 'Empty'),
    cost: 'Clearing it costs a new download of each video.',
  },
  search: {
    name: 'Search cache',
    holds: (c) => (c.titles || c.searches ? `${count(c.titles, 'title')}, ${count(c.searches, 'search', 'searches')}` : 'Empty'),
    cost: 'Clearing it costs a new search for each title.',
  },
  nzb: {
    name: 'NZB file cache',
    holds: (c) => (c.files ? `${count(c.files, 'file')}, ${formatBytes(c.bytes)}` : 'Empty'),
    cost: 'Clearing it costs a new indexer download for each title.',
  },
  sources: {
    name: 'Source memory',
    holds: (c) => (c.healthy || c.dead ? `${count(c.healthy, 'healthy Source')}, ${c.dead.toLocaleString('en-US')} dead` : 'Empty'),
    cost: 'Clearing it costs a new check of each Source.',
  },
};
const CACHE_NAMES = Object.keys(CACHES) as CacheName[];

/** What is in each cache, each cleared by its own button, and all of them by one. Counted apart from the page's status,
 *  which does not wait for it. */
function Caches() {
  const [held, setHeld] = useState<CachesHeld | null>(null);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState<CacheName | 'all' | null>(null);
  const [said, setSaid] = useState<{ of: CacheName | 'all'; ok: boolean; text: string } | null>(null);
  const read = useCallback(async () => {
    try {
      setHeld(await getCaches());
      setUnread(false);
    } catch {
      setUnread(true);
    }
  }, []);
  useEffect(() => void read(), [read]);

  const clear = async (which: CacheName | 'all') => {
    if (busy) return;
    setBusy(which);
    setSaid(null);
    try {
      const r = await clearCache(which === 'all' ? undefined : which);
      setHeld(r.caches);
      setUnread(false);
      setSaid({ of: which, ok: true, text: r.message });
    } catch (e) {
      setSaid({ of: which, ok: false, text: notCleared(e) });
      await read(); // some of it may be gone
    }
    setBusy(null);
  };

  const line = (which: CacheName | 'all', otherwise: string) => (
    <span role="status" aria-live="polite" className="text-[13px] text-text-muted [overflow-wrap:anywhere]">
      {busy === which ? (
        <StateLine tone="checking" className="text-[13px]">Clearing…</StateLine>
      ) : said?.of === which ? (
        <StateLine tone={said.ok ? 'ok' : 'danger'} className="text-[13px]">{said.text}</StateLine>
      ) : (
        otherwise
      )}
    </span>
  );
  const button = (which: CacheName | 'all', label: string, name: string) => (
    // Not `disabled` while one is cleared: the button pressed would lose the focus.
    <button type="button" data-search-target={`clear-${which}`} aria-label={name} aria-disabled={busy !== null}
      className={cn(quiet, 'col-start-2 row-start-1 justify-self-end aria-disabled:cursor-not-allowed aria-disabled:opacity-45 sm:col-start-3')} onClick={() => void clear(which)}>
      {label}
    </button>
  );
  const holds = <K extends CacheName>(which: K) => {
    const c = held?.[which];
    return c ? CACHES[which].holds(c as NonNullable<CachesHeld[K]>) : unread ? 'Could not be read' : 'Counting…';
  };
  return (
    <Block title="Caches" note="Kept so that lists and plays start faster" className="xl:col-start-1 xl:row-start-3">
      <ul className={list} aria-busy={!held && !unread}>
        {CACHE_NAMES.filter((which) => which !== 'video' || !held || held.video).map((which) => (
          <li key={which} className={cacheRow}>
            <span className="font-semibold">{CACHES[which].name}</span>
            <span className={cacheWords}>
              <span className="tabular-nums">{holds(which)}</span>
              {line(which, CACHES[which].cost)}
            </span>
            {button(which, 'Clear', `Clear ${CACHES[which].name}`)}
          </li>
        ))}
        <li className={cacheRow}>
          <span className="font-semibold">All of them</span>
          <span className={cacheWords}>{line('all', 'Your settings, install links and play history stay.')}</span>
          {button('all', 'Clear all', 'Clear all caches')}
        </li>
      </ul>
    </Block>
  );
}

function ThisApp({ version }: { version: string | null }) {
  return (
    <Block title="Codename: Kaiju" className="xl:col-start-2 xl:row-start-2">
      <ul className={list}>
        <li className={railRow}>
          <Two top={<>Version <span className="tabular-nums">{version ?? '…'}</span></>} />
        </li>
        <DetailedLog />
      </ul>
    </Block>
  );
}

export function StatusPage() {
  const { status } = useAuth();
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const fetchStatus = useCallback(async (fresh: boolean) => {
    try {
      const data = await getStatus(fresh);
      setLoad({ phase: 'ready', data });
    } catch (e) {
      setLoad({ phase: 'failed', error: e instanceof CallError ? e : new CallError(String(e)) });
    }
    setNow(Date.now());
  }, []);

  useEffect(() => {
    if (status === 'login_required' || status === 'setup_required') {
      setLoad({ phase: 'failed', error: new CallError(status === 'setup_required' ? SETUP_REQUIRED : 'Not signed in', true) });
      return;
    }
    if (status !== 'authenticated') return;
    void fetchStatus(false);
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(tick);
  }, [fetchStatus, status]);

  const recheck = async () => {
    setChecking(true);
    await fetchStatus(true);
    setChecking(false);
  };

  const data = load.phase === 'ready' ? load.data : null;
  const verdict = load.phase === 'ready' ? load.data.verdict : load.phase === 'failed' ? { error: load.error } : 'loading';
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="Status" sub="Whether everything plays, at a glance." />
      <Strip verdict={verdict} checking={checking} onCheck={recheck} />
      {status === 'authenticated' && <SurveyLine data={data} />}
      {status === 'authenticated' && <TvLinkWarning />}
      {load.phase === 'failed' && load.error.signedOut && status !== 'setup_required' && (
        <Block title="Sign in" note="The login made when Codename: Kaiju was set up" className="max-w-[640px]">
          <SignInForm />
        </Block>
      )}
      {load.phase !== 'failed' && (
        <div className="grid grid-cols-1 gap-y-8 xl:grid-cols-[minmax(0,1fr)_320px] xl:grid-rows-[auto_auto] xl:gap-x-10">
          <Connections data={data} now={now} checking={checking} onCheck={recheck} />
          <RecentPlays data={data} now={now} onCleared={() => void fetchStatus(false)} />
          <Today data={data} />
          <Caches />
          <ThisApp version={data?.version ?? null} />
        </div>
      )}
    </div>
  );
}
