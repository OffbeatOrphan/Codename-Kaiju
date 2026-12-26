// What a Biome's questions are made of: the round mark, a choice on a tile, and a switch that says Never.
import { useId, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export function Mark({ on, children }: { on: boolean; children?: ReactNode }) {
  return (
    <span
      aria-hidden
      className={cn(
        'grid size-[22px] shrink-0 place-items-center rounded-full text-[13px] leading-none font-bold',
        on ? 'bg-accent text-on-accent' : 'border-[1.5px] border-border-strong text-text-muted',
      )}
    >
      {children}
    </span>
  );
}

export const Tick = () => <Check size={14} strokeWidth={3} />;

export function Tile({ name, about, on, onPress }: { name: string; about?: string; on: boolean; onPress: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onPress}
      className={cn(
        'flex min-h-12 cursor-pointer items-start gap-2.5 rounded-sm border px-3 py-2.5 text-left leading-5',
        on ? 'border-accent bg-accent-soft' : 'border-border-strong bg-surface hover:bg-raised',
      )}
    >
      <Mark on={on}>{on && <Tick />}</Mark>
      <span className="min-w-0 flex-1">
        <span className="block font-semibold">{name}</span>
        {about && <span className="block text-[13px] leading-[18px] text-text-muted">{about}</span>}
      </span>
    </button>
  );
}

/** Off is Never, in words and in the danger color; the whole row is the switch. */
export function NeverSwitch({ name, about, on, onChange }: { name: string; about: string; on: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-labelledby={`${id}-name`}
      aria-describedby={`${id}-about ${id}-state`}
      onClick={() => onChange(!on)}
      className="flex min-h-14 w-full cursor-pointer items-center gap-3 border-b border-border px-3.5 py-2 text-left last:border-b-0 hover:bg-raised focus-visible:-outline-offset-2"
    >
      <span className="min-w-0 flex-1">
        <span id={`${id}-name`} className="block font-semibold">{name}</span>
        <span id={`${id}-about`} className="block text-[13px] leading-[18px] text-text-muted">{about}</span>
      </span>
      <span id={`${id}-state`} className={cn('text-[13px] leading-[18px]', !on && 'font-bold text-danger')}>{on ? 'If nothing else' : 'Never'}</span>
      <span
        aria-hidden
        className={cn('flex h-6 w-10 shrink-0 items-center rounded-full border-[1.5px] px-[2px] transition-colors duration-100 ease-out', on ? 'border-accent-text bg-accent' : 'border-danger bg-danger-soft')}
      >
        <span className={cn('size-4 rounded-full transition-transform duration-100 ease-out', on ? 'translate-x-4 bg-on-accent' : 'bg-danger')} />
      </span>
    </button>
  );
}
