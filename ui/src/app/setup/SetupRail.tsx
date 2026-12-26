// The setup rail: the four steps with where you are, and for Connect what this step still needs, with Next.
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { Check, Lock } from 'lucide-react';
import { Block, row } from '@/components/layout';
import { Button, StateLine } from '@/components/form';
import { setupSteps } from '@/pages';
import { cn } from '@/lib/utils';
import type { SetupPart, SetupState } from './useSetupState';
import { connectNeeds, lockOf } from './lock';

function stepState(n: number, current: number, state: SetupState | null): { text: string; done: boolean; locked: boolean } {
  if (n === current) return { text: 'You are here', done: false, locked: false };
  if (n === 1)
    return {
      text: state?.passed.login ? 'Done' : 'Not done',
      done: !!state?.passed.login,
      locked: false,
    };
  if (n === 2 || n === 3) {
    const done = !!state && (n === 2 ? connectNeeds(state).length === 0 : state.passed.biome);
    return { text: done ? 'Done' : 'Not done', done, locked: false };
  }
  if (state?.finished) return { text: 'Done', done: true, locked: false };
  const lock = state && lockOf(state);
  return state && !lock ? { text: 'Ready', done: false, locked: false } : { text: lock ? `Locked: ${lock.reason}` : 'Locked until your Biome is set up', done: false, locked: true };
}

function Steps({ current, state }: { current: number; state: SetupState | null }) {
  return (
    <ol aria-label="Setup steps" className="m-0 list-none p-0">
      {setupSteps.map((s) => {
        const now = s.n === current;
        const st = stepState(s.n, current, state);
        const Icon = st.done ? Check : st.locked ? Lock : null;
        return (
          <li key={s.n} aria-current={now ? 'step' : undefined} className={cn(row, 'flex items-start gap-3', now && 'bg-accent-soft')}>
            <span
              aria-hidden
              className={cn(
                'font-display flex size-7 shrink-0 items-center justify-center rounded-full text-[13px] font-bold',
                now ? 'bg-accent text-on-accent' : 'border border-border-strong text-text-muted',
              )}
            >
              {Icon ? <Icon size={14} strokeWidth={2.75} /> : s.n}
            </span>
            <span className="flex flex-col gap-0.5">
              <span className={cn('font-semibold', st.locked && 'text-text-muted')}>
                {s.n}. {s.title}
              </span>
              <span className="text-[13px] text-text-muted">{st.text}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

const PART_NAMES: Record<Exclude<SetupPart, 'login' | 'biome'>, string> = {
  provider: 'Usenet provider',
  tmdb: 'TMDB key',
  indexer: 'First indexer',
  tvdb: 'TVDB key',
};

/** What Connect still needs, from the server's setup state; `failed` marks parts whose last test failed here. */
function ThisStep({ state, failed }: { state: SetupState; failed: Partial<Record<SetupPart, boolean>> }) {
  const navigate = useNavigate();
  const left = connectNeeds(state).length;
  // An install that is set up already is not held up by a part it never had.
  const open = left === 0 || state.finished;
  const parts = (['provider', 'tmdb', 'indexer', 'tvdb'] as const).map((k) => ({
    k,
    name: PART_NAMES[k],
    ok: state.passed[k],
    bad: !state.passed[k] && !!failed[k],
    optional: k === 'tvdb',
  }));
  return (
    <Block title="This step" note={open ? 'Ready' : `${left} to go`}>
      <ul className="m-0 list-none p-0">
        {parts.map((r) => (
          <li key={r.k} className="flex min-h-10 items-center justify-between gap-4 border-b border-border px-4 py-2">
            <span className="font-semibold">{r.name}</span>
            <StateLine tone={r.ok ? 'ok' : r.bad ? 'danger' : 'off'} className="text-[13px]">
              {r.ok ? 'Passed' : r.bad ? 'Test failed' : r.optional ? 'Optional' : 'Needed'}
            </StateLine>
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-2 bg-raised px-4 py-3">
        <p role="status" aria-live="polite" className="m-0 text-[13px] text-text-muted">
          {open ? 'Everything needed is connected.' : 'Next opens when the provider, the TMDB key and an indexer have passed.'}
        </p>
        <Button kind="primary" disabled={!open} onClick={() => navigate('/setup/biome')} className="self-start">
          Next: Set up your Biome
        </Button>
      </div>
    </Block>
  );
}

export function SetupRail({
  current,
  state,
  failed = {},
  children,
}: {
  current: 1 | 2 | 3 | 4;
  state: SetupState | null;
  failed?: Partial<Record<SetupPart, boolean>>;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-8 xl:sticky xl:top-6">
      <Block title="Setup">
        <Steps current={current} state={state} />
      </Block>
      {current === 2 && state && <ThisStep state={state} failed={failed} />}
      {children}
    </div>
  );
}
