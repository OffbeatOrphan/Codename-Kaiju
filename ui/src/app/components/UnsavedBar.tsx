// The bar a draft page saves from (Results is a draft with an "Unsaved changes" bar). It sticks to
// the bottom of the window while the page has changes, says so in words, and holds the page's one primary button.
// Its words sit in a live region that is always there, so "Unsaved changes", "Saving…", "Saved" and a refused save
// are each heard when they appear. Closed (no changes, or "Saved"), it is a plain line in the page: nothing sticky is
// left over the rows under it.
import { CircleAlert, CircleCheck, CircleX, LoaderCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

export type DraftState = { phase: 'clean' } | { phase: 'dirty' } | { phase: 'saving' } | { phase: 'saved' } | { phase: 'failed'; error: string };

export function UnsavedBar({ state, onSave, onDiscard }: { state: DraftState; onSave: () => void; onDiscard: () => void }) {
  const open = state.phase === 'dirty' || state.phase === 'saving' || state.phase === 'failed';
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-2',
        open ? 'sticky bottom-4 z-10 min-h-14 rounded-md border border-border-strong bg-raised px-4 py-2.5 shadow-pop' : 'min-h-6',
      )}
    >
      <div role="status" className="min-w-0 flex-1 font-medium">
        {state.phase === 'dirty' && <Line icon={CircleAlert} className="whitespace-nowrap text-warn">Unsaved changes</Line>}
        {state.phase === 'saving' && <Line icon={LoaderCircle} className="whitespace-nowrap text-text-muted" spin>Saving…</Line>}
        {state.phase === 'saved' && <Line icon={CircleCheck} className="whitespace-nowrap text-ok">Saved</Line>}
        {state.phase === 'failed' && <Line icon={CircleX} className="text-danger">Not saved: {state.error}</Line>}
      </div>
      {open && (
        <div className="flex items-center gap-4 max-sm:basis-full max-sm:justify-end">
          <button
            type="button"
            onClick={onDiscard}
            disabled={state.phase === 'saving'}
            className="min-h-6 cursor-pointer font-semibold text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2 disabled:cursor-not-allowed"
          >
            Discard changes
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={state.phase === 'saving'}
            className="inline-flex min-h-8 cursor-pointer items-center rounded-sm bg-accent px-3 font-semibold text-on-accent hover:brightness-95 disabled:cursor-not-allowed"
          >
            Save
          </button>
        </div>
      )}
    </div>
  );
}

function Line({ icon: I, className, spin, children }: { icon: typeof CircleCheck; className: string; spin?: boolean; children: React.ReactNode }) {
  return (
    <span className={cn('inline-flex items-start gap-1.5', className)}>
      <I aria-hidden size={16} strokeWidth={2.25} className={cn('mt-[3px] shrink-0', spin && 'animate-spin')} />
      <span>{children}</span>
    </span>
  );
}
