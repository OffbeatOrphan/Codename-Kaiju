// The folded Rate limits section of an indexer's Edit: seven numbers, saved together by a button of their own, without
// the indexer's key or a test search. Folded, it says in short what is set. The server's own check says what can't be
// used (src/indexers/rateLimits.ts), beside its field and before anything is sent.
import { useRef, useState, type FormEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Collapsible } from '@base-ui/react/collapsible';
import { ChevronRight } from 'lucide-react';
import { Button, FormFooter, type SaveResult } from '@/components/form';
import { cn } from '@/lib/utils';
import {
  AMBUSH_GRABS, RATE_LIMITS, RATE_LIMIT_NAMES, checkRateLimits, maxInSixtySeconds, type RateLimit,
} from '../../../../../src/indexers/rateLimits.ts';
import { saveRateLimits, type IndexerRow, type RateLimits } from './api';

const HINTS: Record<RateLimit, string> = {
  burst: 'Requests it may get at once after a quiet while. Needs the next number too.',
  perMinute: 'Requests that may follow each minute after that.',
  maxConcurrent: 'Requests under way at the same time.',
  cooldownMinutes: 'How long to leave it alone when it refuses without saying how long. Blank: 1, 5, 15, then 30.',
  searchesPerDay: 'Searches in any 24 hours.',
  grabsPerDay: 'NZB downloads in any 24 hours.',
  ambushGrabs: `NZB downloads for a title you have only opened. 0 is no limit; blank goes back to ${AMBUSH_GRABS}.`,
};

type Typed = Record<RateLimit, string>;

const typedOf = (limits: RateLimits) =>
  Object.fromEntries(RATE_LIMITS.map((k) => [k, String(limits[k] ?? (k === 'ambushGrabs' ? AMBUSH_GRABS : ''))])) as Typed;

/** What was typed, as the check reads it: blank is not set, digits are a number, and anything else stays text. */
const givenOf = (typed: Typed) =>
  Object.fromEntries(RATE_LIMITS.map((k) => {
    const v = typed[k].trim();
    return [k, v === '' ? undefined : /^\d+$/.test(v) ? Number(v) : v];
  }));

/** "None set, at most 3 downloads before a press": that last limit is on without being set. */
function inShort(limits: RateLimits): string {
  const set = RATE_LIMITS.filter((k) => k !== 'ambushGrabs' && limits[k] !== undefined).length;
  const before = limits.ambushGrabs ?? AMBUSH_GRABS;
  return `${set || 'None'} set, ${before === 0 ? 'no limit on' : `at most ${before.toLocaleString('en-US')}`} ${before === 1 ? 'download' : 'downloads'} before a press`;
}

function MaxInSixty({ typed }: { typed: Typed }) {
  const { limits, wrong } = checkRateLimits(givenOf(typed));
  const max = maxInSixtySeconds(limits);
  const said = wrong.perMinute || (wrong.burst && max !== null) ? '–' : max === null ? 'no limit' : max.toLocaleString('en-US');
  return (
    <p className="m-0 flex justify-between gap-4 rounded-sm bg-raised px-3 py-2 text-[13px]">
      <span className="text-text-muted">Max in 60 s</span>
      <output className="font-semibold tabular-nums">{said}</output>
    </p>
  );
}

function NumberRow({ id, name, value, onChange, error }: { id: string; name: RateLimit; value: string; onChange: (v: string) => void; error?: string }) {
  return (
    <div data-limit-row className="grid grid-cols-[minmax(0,1fr)_88px] items-start gap-x-4 gap-y-1">
      <div className="min-w-0">
        <label htmlFor={id} className="text-[13px] font-semibold">
          {RATE_LIMIT_NAMES[name]}
        </label>
        <p id={`${id}-hint`} className="m-0 text-[13px] text-text-muted">
          {HINTS[name]}
        </p>
      </div>
      <input
        id={id}
        name={name}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={name === 'cooldownMinutes' ? 'Auto' : 'No limit'}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
        className={cn(
          'h-9 w-full min-w-0 rounded-sm border border-border-strong bg-surface px-3 text-[14px] text-text placeholder:text-text-muted',
          error && 'border-danger',
        )}
      />
      {error && (
        <p id={`${id}-error`} className="col-span-full m-0 text-[13px] font-medium text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** Scrolls the field, with what is said of it, clear of the bar the form ends in: a browser takes one behind it for visible. */
const reveal = (field: Element) => (field.closest('[data-limit-row]') ?? field).scrollIntoView({ block: 'nearest' });

/** `startOpen`: the search box asked for this section. `triggerRef` is its heading, for the dialog to focus then. */
export function RateLimitsSection({ ix, startOpen, triggerRef, onSaved }: {
  ix: IndexerRow;
  startOpen: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onSaved: (limits: RateLimits) => void;
}) {
  const [saved, setSaved] = useState(ix.rateLimits);
  const [typed, setTyped] = useState(() => typedOf(ix.rateLimits));
  const [wrong, setWrong] = useState<Partial<Record<RateLimit, string>>>({});
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const form = useRef<HTMLFormElement>(null);

  const type = (k: RateLimit, v: string) => {
    setTyped((t) => ({ ...t, [k]: v }));
    // Burst's refusal can be about the number after it.
    setWrong((w) => ({ ...w, [k]: undefined, ...(k === 'perMinute' ? { burst: undefined } : {}) }));
    setResult({ phase: 'idle' });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const { limits, wrong: refused } = checkRateLimits(givenOf(typed));
    const first = RATE_LIMITS.find((k) => refused[k]);
    // Drawn at once: what is said under the last field makes the room it scrolls into.
    flushSync(() => {
      setWrong(refused);
      if (first) setResult({ phase: 'done', ok: false, text: 'Not saved: see the number marked above.' });
    });
    if (first) {
      const field = form.current?.querySelector<HTMLInputElement>(`[name="${first}"]`);
      field?.focus({ preventScroll: true });
      if (field) reveal(field);
      return;
    }
    setResult({ phase: 'busy' });
    const r = await saveRateLimits(ix.name, limits);
    setResult({ phase: 'done', ok: r.ok, text: r.ok ? r.message : `Not saved: ${r.message}` });
    if (!r.ok) return;
    setSaved(limits);
    setTyped(typedOf(limits));
    onSaved(limits);
  };

  return (
    <Collapsible.Root defaultOpen={startOpen} className="-mx-6 -mb-5 border-t border-border">
      <Collapsible.Trigger
        ref={triggerRef}
        data-search-target={`rate-limits-${ix.name}`}
        className="group flex min-h-10 w-full cursor-pointer items-center justify-between gap-4 px-6 py-3 text-left hover:bg-raised focus-visible:-outline-offset-2"
      >
        <span className="flex min-w-0 flex-col">
          <span className="text-[14px] font-semibold">Rate limits</span>
          <span className="text-[13px] text-text-muted">{inShort(saved)}</span>
        </span>
        <ChevronRight aria-hidden size={18} className="shrink-0 transition-transform duration-200 ease-out group-data-[panel-open]:rotate-90" />
      </Collapsible.Trigger>
      <Collapsible.Panel className="border-t border-border px-6 pt-4">
        {/* The bar it ends in stays in sight while the dialog scrolls; a field that is refused or reached with Tab stops
            above it (scroll-mb: the bar with its words on a second line). -bottom-5: over the dialog's own padding. */}
        <form ref={form} noValidate aria-label="Rate limits" onKeyUp={(e) => e.key === 'Tab' && reveal(e.target as Element)} className="[&_[data-limit-row]]:scroll-mt-4 [&_[data-limit-row]]:scroll-mb-28 flex flex-col gap-4 [&>:last-child]:sticky [&>:last-child]:-bottom-5 [&>:last-child]:z-10 [&>:last-child]:-mx-6 [&>:last-child]:mb-0 [&>:last-child]:px-6" onSubmit={submit}>
          <p className="m-0 text-[13px] text-text-muted">Fill in what you know of this indexer’s own limits. Saving needs no key.</p>
          {RATE_LIMITS.map((k) => (
            <div key={k} className="contents">
              <NumberRow id={`rate-limit-${k}`} name={k} value={typed[k]} onChange={(v) => type(k, v)} error={wrong[k]} />
              {k === 'perMinute' && <MaxInSixty typed={typed} />}
            </div>
          ))}
          <FormFooter result={result} busyText="Saving…">
            <Button type="submit" disabled={result.phase === 'busy'}>
              Save rate limits
            </Button>
          </FormFooter>
        </form>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
