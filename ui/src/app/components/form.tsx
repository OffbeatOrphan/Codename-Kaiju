// Form parts, styled only with role tokens: buttons (one primary per area, quiet text links for the
// rest), a labelled text field with its hint and its error in words, a switch that says On or Off, a state said in
// words with a shape (never colour alone), and the footer bar a connection form ends in, holding Save and the result.
import { useId, type ComponentPropsWithRef, type ReactNode } from 'react';
import { Switch } from '@base-ui/react/switch';
import { CircleAlert, CircleCheck, CircleMinus, CircleX, LoaderCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

/** `danger`: the one button that removes something for good (a delete), in place of the area's primary. */
type ButtonKind = 'primary' | 'danger' | 'secondary' | 'quiet';

export function Button({ kind = 'secondary', className, ...p }: ComponentPropsWithRef<'button'> & { kind?: ButtonKind }) {
  return (
    <button
      type="button"
      {...p}
      className={cn(
        'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-sm text-[14px] leading-tight font-semibold',
        'transition-colors duration-100 ease-out disabled:cursor-not-allowed disabled:opacity-[.45]',
        kind !== 'quiet' && 'min-h-8 px-3',
        kind === 'primary' && 'bg-accent text-on-accent hover:brightness-95',
        kind === 'danger' && 'bg-danger text-on-danger hover:brightness-95',
        kind === 'secondary' && 'border border-border-strong bg-surface text-text hover:bg-raised',
        kind === 'quiet' && 'min-h-6 px-0 text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2',
        className,
      )}
    />
  );
}

type FieldProps = ComponentPropsWithRef<'input'> & {
  label: string;
  hint?: ReactNode;
  error?: ReactNode;
  wrapClass?: string;
};

/** A text field: label above, hint below, and its error in words when the value can't be used. */
export function TextField({ label, hint, error, wrapClass, className, id, ...input }: FieldProps) {
  const own = useId();
  const fid = id ?? own;
  const described = [hint && `${fid}-hint`, error && `${fid}-error`].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', wrapClass)}>
      <label htmlFor={fid} className="text-[13px] font-semibold">
        {label}
      </label>
      <input
        id={fid}
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={described}
        {...input}
        className={cn(
          'h-9 w-full min-w-0 rounded-sm border border-border-strong bg-surface px-3 text-[14px] text-text placeholder:text-text-muted',
          error && 'border-danger',
          className,
        )}
      />
      {hint && (
        <p id={`${fid}-hint`} className="m-0 text-[13px] text-text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${fid}-error`} className="m-0 text-[13px] font-medium text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** A switch with its label beside it, saying On or Off. */
export function Toggle({ checked, onChange, label, note }: { checked: boolean; onChange: (v: boolean) => void; label: string; note?: string }) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="flex min-w-0 flex-col">
        <span id={id} className="text-[13px] font-semibold">
          {label}
        </span>
        {note && (
          <span id={`${id}-note`} className="text-[13px] text-text-muted">
            {note}
          </span>
        )}
      </span>
      <span className="inline-flex items-center gap-2 text-[13px] font-medium text-text-muted">
        <Switch.Root
          checked={checked}
          onCheckedChange={onChange}
          aria-labelledby={id}
          aria-describedby={note ? `${id}-note` : undefined}
          className="relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border border-border-strong bg-sunken transition-colors duration-100 ease-out data-[checked]:border-accent-text data-[checked]:bg-accent"
        >
          <Switch.Thumb className="block size-[18px] translate-x-[2px] rounded-full bg-surface transition-transform duration-100 ease-out data-[checked]:translate-x-[18px] data-[checked]:bg-on-accent" />
        </Switch.Root>
        <span aria-hidden>{checked ? 'On' : 'Off'}</span>
      </span>
    </div>
  );
}

export type Tone = 'ok' | 'warn' | 'danger' | 'off' | 'checking';
const toneIcon = {
  ok: CircleCheck,
  warn: CircleAlert,
  danger: CircleX,
  off: CircleMinus,
  checking: LoaderCircle,
};
const toneText = {
  ok: 'text-ok',
  warn: 'text-warn',
  danger: 'text-danger',
  off: 'text-text-muted',
  checking: 'text-text-muted',
};

/** A state in words, with a shape beside it. */
export function StateLine({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  const Icon = toneIcon[tone];
  return (
    <span className={cn('inline-flex items-start gap-1.5 font-medium', toneText[tone], className)}>
      <Icon aria-hidden size={16} strokeWidth={2.25} className={cn('mt-[2px] shrink-0', tone === 'checking' && 'animate-spin')} />
      <span>{children}</span>
    </span>
  );
}

/** What Save and test found, for the status region beside the button. */
export type SaveResult = { phase: 'idle' } | { phase: 'busy' } | { phase: 'done'; ok: boolean; text: ReactNode; warning?: string };

/** The bar a connection form ends in: its Save button, then the result in words in a polite live region. */
export function FormFooter({ children, result, busyText = 'Testing…' }: { children: ReactNode; result: SaveResult; busyText?: string }) {
  return (
    <div className="-mx-4 -mb-4 mt-1 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-raised px-4 py-2.5">
      {children}
      <div role="status" aria-live="polite" className="flex min-h-6 min-w-0 flex-col gap-1 text-[14px]">
        {result.phase === 'busy' && <StateLine tone="checking">{busyText}</StateLine>}
        {result.phase === 'done' && <StateLine tone={result.ok ? 'ok' : 'danger'}>{result.text}</StateLine>}
        {result.phase === 'done' && result.warning && <StateLine tone="warn">{result.warning}</StateLine>}
      </div>
    </div>
  );
}
