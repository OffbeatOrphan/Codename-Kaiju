// A switch that saves at once and shows Saved under it. It shows what
// Codename: Kaiju has saved: a change is sent, and only a save that comes back moves the switch; a failed one leaves it where
// it was and says why in words. The result is in a polite status region on a row of its own under the switch, so the
// switch and the lines beside it never move when it appears. Its own file, so every page uses the same one.
import { useId, useState } from 'react';
import { Switch } from '@base-ui/react/switch';
import { CircleCheck, CircleX, LoaderCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

type Saving = { phase: 'idle' } | { phase: 'busy' } | { phase: 'saved' } | { phase: 'failed'; why: string };

export function SavingSwitch({
  label, cost, checked, save, describedBy, className,
}: {
  label: string;
  /** The line under the label: what switching it on does and costs. It describes the switch. */
  cost: string;
  /** What Codename: Kaiju has saved. */
  checked: boolean;
  /** Save the new value; resolves on success, rejects with an Error whose message says why in words. */
  save: (on: boolean) => Promise<void>;
  /** Ids of other lines that describe the switch (read after the cost). */
  describedBy?: string;
  className?: string;
}) {
  const id = useId();
  const [saving, setSaving] = useState<Saving>({ phase: 'idle' });
  const change = async (on: boolean) => {
    setSaving({ phase: 'busy' });
    try {
      await save(on);
      setSaving({ phase: 'saved' });
    } catch (e) {
      setSaving({ phase: 'failed', why: (e as Error).message });
    }
  };
  return (
    <div className={cn('flex flex-wrap items-center justify-between gap-x-6 gap-y-2', className)}>
      <span className="flex min-w-0 flex-1 basis-64 flex-col">
        {/* A click on the name works too (the keyboard has the switch itself). */}
        <span id={`${id}-label`} className="cursor-pointer self-start font-semibold" onClick={() => saving.phase !== 'busy' && void change(!checked)}>
          {label}
        </span>
        <span id={`${id}-cost`} className="text-[13px] text-text-muted">
          {cost}
        </span>
      </span>
      {/* The switch, then the result on a row of its own: the switch never moves when the result appears. */}
      <span className="inline-flex items-center gap-x-3">
        <span className="inline-flex items-center gap-2 text-[13px] font-medium text-text-muted">
          <Switch.Root
            checked={checked}
            disabled={saving.phase === 'busy'}
            onCheckedChange={(on) => void change(on)}
            aria-labelledby={`${id}-label`}
            aria-describedby={[`${id}-cost`, describedBy].filter(Boolean).join(' ')}
            className="relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border border-border-strong bg-sunken transition-colors duration-100 ease-out data-[checked]:border-accent-text data-[checked]:bg-accent data-[disabled]:cursor-wait"
          >
            <Switch.Thumb className="block size-[18px] translate-x-[2px] rounded-full bg-surface transition-transform duration-100 ease-out data-[checked]:translate-x-[18px] data-[checked]:bg-on-accent" />
          </Switch.Root>
          <span aria-hidden className="w-6">{checked ? 'On' : 'Off'}</span>
        </span>
      </span>
      <span role="status" aria-live="polite" className="flex basis-full justify-end text-[13px] font-medium">
          {saving.phase === 'busy' && (
            <span className="inline-flex items-center gap-1.5 text-text-muted">
              <LoaderCircle aria-hidden size={16} strokeWidth={2.25} className="animate-spin" />
              Saving…
            </span>
          )}
          {saving.phase === 'saved' && (
            <span className="inline-flex items-center gap-1.5 text-ok">
              <CircleCheck aria-hidden size={16} strokeWidth={2.25} />
              Saved
            </span>
          )}
          {saving.phase === 'failed' && (
            <span className="inline-flex items-start gap-1.5 text-danger">
              <CircleX aria-hidden size={16} strokeWidth={2.25} className="mt-[2px] shrink-0" />
              <span>Not saved: {saving.why}</span>
            </span>
          )}
      </span>
    </div>
  );
}
