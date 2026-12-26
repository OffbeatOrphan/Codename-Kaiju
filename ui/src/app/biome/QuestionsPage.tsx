// The page that asks a Biome's eight questions: one open at a time, Next off until it is answered, an answered one folded
// with its answer and Change. Setting up and adding ask them in order and end in one button; editing shows them all
// folded, and each is saved by itself. It holds the answers while it is open and saves nothing itself: whoever shows
// it gives the answers in and gets them out through its props.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ChevronLeft } from 'lucide-react';
import type { BiomeDraft, BiomePicks } from '@/biome';
import { Button } from '@/components/form';
import { box, PageHead } from '@/components/layout';
import { cn } from '@/lib/utils';
import { Mark, Tick } from '@/biome/parts';
import { QuestionBody } from '@/biome/QuestionBody';
import { answer, limitTooSmallForRemux, passed, QUESTIONS, resumeAt, sameDraft } from '@/biome/questions';

interface Shared {
  /** The Biome's name. */
  name: string;
  /** The answers as the page opens (`notSetUp()` for none). Read once: give the page another `key` for another Biome. */
  initial: BiomeDraft;
  /** Beside the questions, from the answers so far. */
  rail?: (answers: BiomeDraft) => ReactNode;
  /** Quiet back link shown directly above the page title. */
  back?: { to: string; label: string };
}

interface Asking {
  /** Every change on the way, to go on after a reload. */
  onDraft?: (answers: BiomeDraft) => void;
  /** All eight are answered and the last button is pressed. A rejection's message is shown, and the page stays. */
  onComplete: (picks: BiomePicks) => void | Promise<void>;
  /** With it there is a Cancel. */
  onCancel?: () => void;
  /** The last button's words, in place of "Next step" (setup) or "Add <name>" (add). */
  completeLabel?: string;
}

export type QuestionsPageProps = Shared & (
  | ({ mode: 'setup' | 'add' } & Asking)
  | {
      mode: 'edit';
      /** One question was changed: all eight answers, the others as they were. A rejection's message is shown. */
      onSave: (picks: BiomePicks) => void | Promise<void>;
      /** Whether the open question holds a change that is not saved yet. */
      onUnsaved?: (unsaved: boolean) => void;
    }
);

const HEAD = {
  setup: (name: string) => ['Set up your Biome', `Setup, step 3 of 4. A Biome is one screen, and how movies and shows look on it. Your first one is ${name}.`],
  add: (name: string) => [`Set up ${name}`, 'How should movies and shows look on this one?'],
  edit: (name: string) => [name, 'What this Biome plays. Open a line to change it.'],
};
const CLOSED = -1;

export function QuestionsPage(props: QuestionsPageProps) {
  const { mode, name, initial, rail, back } = props;
  const id = useId();
  const editing = mode === 'edit';
  const [draft, setDraft] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [reached, setReached] = useState(() => (editing ? QUESTIONS.length : resumeAt(initial)));
  const [open, setOpen] = useState(() => (editing || reached === QUESTIONS.length ? CLOSED : reached));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  /** The question that was just saved, to say so on its line. */
  const [justSaved, setJustSaved] = useState(CLOSED);
  const at = editing ? QUESTIONS.length : passed(draft, reached);
  const ready = at === QUESTIONS.length;
  const unsaved = editing && !sameDraft(draft, saved);

  const onUnsaved = props.mode === 'edit' ? props.onUnsaved : undefined;
  useEffect(() => onUnsaved?.(unsaved), [onUnsaved, unsaved]);

  // The keyboard goes with the question that opens, and with the last button when there is none left.
  const page = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    const el = focusNext.current && page.current?.querySelector<HTMLElement>(`[data-focus="${focusNext.current}"]`);
    focusNext.current = null;
    if (!el) return;
    el.focus({ preventScroll: true });
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    (el.closest('section') ?? el).scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' });
  }, [open]);
  const show = (i: number, focus: number | 'ready') => {
    focusNext.current = String(focus);
    setProblem('');
    setOpen(i);
  };

  const change = (part: BiomeDraft) => {
    const next = answer(draft, part);
    setDraft(next);
    setProblem('');
    setJustSaved(CLOSED);
    if (props.mode !== 'edit') props.onDraft?.(next);
  };

  /** Hands the answers over; what went wrong is said on the page. */
  const hand = async (over: (picks: BiomePicks) => void | Promise<void>) => {
    setBusy(true);
    setProblem('');
    try {
      await over(draft as BiomePicks); // every question is answered here
      return true;
    } catch (e) {
      setProblem(`Not saved: ${(e as Error).message}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** Editing: leaves the open question for `next`, saving its change first. */
  const leave = async (next: number, focus: number) => {
    if (props.mode !== 'edit' || busy) return;
    if (unsaved) {
      if (!QUESTIONS[open].answered(draft)) return setProblem('This one needs an answer first.');
      if (!(await hand(props.onSave))) return;
      setSaved(draft);
      setJustSaved(open);
    }
    show(next, focus);
  };
  const press = (i: number) => {
    const next = open === i ? CLOSED : i;
    if (editing) void leave(next, i);
    else show(next, i);
  };
  const goOn = (i: number) => {
    if (editing) return void leave(CLOSED, i);
    const far = Math.max(reached, i + 1);
    const next = passed(draft, far);
    setReached(far);
    if (next === QUESTIONS.length) show(CLOSED, 'ready');
    else show(next, next);
  };

  const [title, sub] = HEAD[mode](name);
  return (
    <div className="flex flex-col gap-6">
      {back ? (
        <div className="flex flex-col gap-2">
          <Link
            to={back.to}
            className="inline-flex min-h-6 self-start items-center gap-0.5 text-[14px] font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2"
          >
            <ChevronLeft aria-hidden size={16} />
            {back.label}
          </Link>
          <PageHead title={title} sub={sub} />
        </div>
      ) : (
        <PageHead title={title} sub={sub} />
      )}
      <div className={cn('grid grid-cols-1 items-start gap-7', rail ? 'xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]' : 'max-w-[640px]')}>
        <div ref={page} className="flex min-w-0 flex-col gap-3">
          {QUESTIONS.map((q, i) => {
            const isOpen = open === i;
            const locked = i > at;
            const done = i < at;
            return (
              <section key={q.id} data-search-target={locked ? undefined : `biome-${q.id}`} className={cn(box, 'overflow-hidden', isOpen && 'border-accent')}>
                <h2 className="m-0">
                  <button
                    type="button"
                    data-focus={i}
                    aria-expanded={isOpen}
                    aria-controls={isOpen ? `${id}-${q.id}` : undefined}
                    disabled={locked}
                    onClick={() => press(i)}
                    className="flex min-h-14 w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left font-sans text-[14px] leading-5 font-normal enabled:hover:bg-raised focus-visible:-outline-offset-2 disabled:cursor-default disabled:text-text-muted disabled:opacity-70"
                  >
                    <Mark on={isOpen || done}>{done && !isOpen ? <Tick /> : i + 1}</Mark>
                    <span className="min-w-0 flex-1">
                      <span className={cn('block', isOpen ? 'font-display text-[17px] leading-6 font-bold' : 'font-semibold')}>{isOpen ? q.ask : q.name}</span>
                      {done && !isOpen && <span className="block text-[13px] leading-[18px] text-text-muted">{q.said(draft)}</span>}
                      {done && !isOpen && q.id === 'maxGbPerHour' && limitTooSmallForRemux(draft) && (
                        <span className="block text-[13px] leading-[18px] text-warn">Remux copies are usually bigger than this, so they’d wait behind the rest.</span>
                      )}
                    </span>
                    {justSaved === i && !isOpen && <span className="text-[13px] font-medium text-ok">Saved</span>}
                    {done && !isOpen && <span className="text-[13px] text-accent-text">Change</span>}
                  </button>
                </h2>
                {isOpen && (
                  <div id={`${id}-${q.id}`} className="flex flex-col gap-3 px-4 pt-1 pb-4">
                    <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
                      <legend className="sr-only">{q.ask}</legend>
                      <QuestionBody id={q.id} answers={draft} change={change} />
                    </fieldset>
                    {problem && <p role="alert" className="m-0 font-medium text-danger">{problem}</p>}
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      {i > 0 && !editing ? <Button className="min-h-9" onClick={() => show(i - 1, i - 1)}>Back</Button> : <span />}
                      <Button kind="primary" className="min-h-9 px-3.5" disabled={busy || !q.answered(draft)} onClick={() => goOn(i)}>
                        {editing || i < reached ? 'Done' : 'Next'}
                      </Button>
                    </div>
                  </div>
                )}
              </section>
            );
          })}
          <p role="status" className="sr-only">{justSaved >= 0 ? `${QUESTIONS[justSaved].name}: saved` : ''}</p>
          {props.mode !== 'edit' && (
            <section
              aria-label="The end of the questions"
              className={cn('flex flex-wrap items-center gap-x-3 gap-y-2', ready ? 'rounded-md border border-accent bg-accent-soft px-4 py-3.5' : 'px-0.5 py-1.5')}
            >
              <p role="status" className={cn('m-0 min-w-0 flex-1 basis-52', ready ? 'font-semibold' : 'text-text-muted')}>
                {ready ? 'Your Biome is ready. You can change it any time.' : `${at} of ${QUESTIONS.length} answered`}
              </p>
              {props.onCancel && <Button className="min-h-9" disabled={busy} onClick={props.onCancel}>Cancel</Button>}
              {ready && (
                <Button kind="primary" data-focus="ready" className="min-h-9 max-w-full shrink px-3.5 break-words" disabled={busy} onClick={() => void hand(props.onComplete)}>
                  {props.completeLabel ?? (mode === 'setup' ? 'Next step' : `Add ${name}`)}
                </Button>
              )}
              {problem && open === CLOSED && <p role="alert" className="m-0 basis-full font-medium text-danger">{problem}</p>}
            </section>
          )}
        </div>
        {rail && <div className="min-w-0 xl:sticky xl:top-5">{rail(draft)}</div>}
      </div>
    </div>
  );
}
