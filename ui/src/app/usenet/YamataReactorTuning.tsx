// Editable raw Yamata Reactor tuning numbers, on the Usenet page and in the Playback page's Yamata Reactor section.
// Omits the saved numbers the Yamata Reactor does not use, so every shown setting takes effect.
import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Info } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Block } from '@/components/layout';
import { Button, FormFooter, StateLine, TextField, Toggle, type SaveResult } from '@/components/form';
import {
  forewatchLine,
  forewatchNotice,
  forewatchReach,
  goBack,
  keepRaise,
  leaveNumbers,
  savedForm,
  switchForewatch,
  typeAtOnce,
  typeChecks,
  type ForewatchForm,
} from './forewatch';
import { resetYamataTuning, saveYamataTuning } from './yamataReactorApi';
import {
  YAMATA_TUNING_GROUPS,
  fieldsShown,
  settingsToRestore,
  validateYamataTuningDraft,
  type YamataNumericFieldSpec,
  type YamataTuningFieldErrors,
  type YamataTuningNumericKey,
  type YamataTuningState,
} from './yamataReactorModel';

export type YamataTuningLoad =
  | { phase: 'loading' }
  | { phase: 'failed'; why: string }
  | { phase: 'ready'; state: YamataTuningState };

function SectionGroup({ title, note, searchTarget, children }: { title: string; note?: string; searchTarget?: string; children: ReactNode }) {
  return (
    <div data-search-target={searchTarget} className="flex flex-col gap-3 border-t border-border pt-4 first:border-t-0 first:pt-0">
      <h3 className="m-0 text-[13px] font-semibold text-accent-text">{title}</h3>
      {note && <p className="m-0 text-[13px] text-text-muted">{note}</p>}
      {children}
    </div>
  );
}

interface TuningProps {
  load: YamataTuningLoad;
  /** How many connections playback has (playbackConnections in yamataReactorModel.ts). */
  connections: number | null | undefined;
  onUpdated: (state: YamataTuningState) => void;
}

export function YamataReactorTuning(props: TuningProps) {
  return (
    <Block title="Yamata Reactor tuning" note="Playing always comes first">
      <YamataReactorTuningForm {...props} />
    </Block>
  );
}

/**
 * What a screen reader is told: `text` once it has stood still for a second, not at each key. Nothing before the first
 * change (`changed`), and nothing that focus has just read out (`heard`).
 */
function useSettled(text: string, changed: boolean): { said: string; heard: (text: string) => void } {
  const [said, setSaid] = useState('');
  const last = useRef(text);
  useEffect(() => {
    if (text === last.current) return;
    const settled = setTimeout(() => {
      last.current = text;
      if (changed) setSaid(text);
    }, 1000);
    return () => clearTimeout(settled);
  }, [text, changed]);
  const heard = (now: string) => {
    last.current = now;
    setSaid('');
  };
  return { said, heard };
}

/** The form alone, for a page with a section of its own around it. */
export function YamataReactorTuningForm({ load, connections, onUpdated }: TuningProps) {
  const [form, setForm] = useState<ForewatchForm | null>(() => (load.phase === 'ready' ? savedForm(null, load.state.settings) : null));
  const [changed, setChanged] = useState(false);
  const answered = useRef<HTMLDivElement>(null);
  const [errors, setErrors] = useState<YamataTuningFieldErrors>({});
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const [busyText, setBusyText] = useState('Saving…');
  const [undoSettings, setUndoSettings] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (load.phase === 'ready') {
      setForm((prev) => savedForm(prev, load.state.settings));
    }
  }, [load]);

  const current = form ?? (load.phase === 'ready' ? savedForm(null, load.state.settings) : null);
  const notice = current && forewatchNotice(current, connections);
  const line = current?.draft.check_ahead ? forewatchLine(current.draft, connections) : '';
  const choose = notice && `Choose ${notice.keep} or Go back before you save.`;
  const { said, heard } = useSettled(notice ? `${notice.text} ${choose}` : line, changed);

  if (load.phase === 'loading') {
    return (
      <div role="status" className="px-4 py-3">
        <StateLine tone="checking">Loading the Yamata Reactor…</StateLine>
      </div>
    );
  }
  if (load.phase === 'failed') {
    return (
      <div className="px-4 py-3">
        <StateLine tone="danger">Couldn't load the Yamata Reactor's settings: {load.why}</StateLine>
      </div>
    );
  }
  const currentForm = current ?? savedForm(null, load.state.settings);
  const currentDraft = currentForm.draft;

  const { defaults } = load.state;
  const busy = result.phase === 'busy';

  /** A change by hand. A field it changes loses its error: Save looks at it again. */
  const change = (to: (form: ForewatchForm) => ForewatchForm) => {
    const next = to(currentForm);
    setForm((prev) => to(prev ?? currentForm));
    setChanged(true);
    setUndoSettings(null);
    setErrors((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => next.draft[key as YamataTuningNumericKey] === currentDraft[key as YamataTuningNumericKey])),
    );
    if (result.phase === 'done') setResult({ phase: 'idle' });
  };

  const setNumeric = (key: YamataTuningNumericKey, value: string) =>
    change((prev) => {
      if (key === 'check_ahead_inflight') return typeAtOnce(prev, value, connections);
      if (key === 'stat_inflight') return typeChecks(prev, value);
      return { ...prev, draft: { ...prev.draft, [key]: value } };
    });

  /** The notice's two buttons. They go with it, so focus moves first, to the place that then says what holds now. */
  const answer = (to: (form: ForewatchForm) => ForewatchForm) => {
    heard(forewatchLine(to(currentForm).draft, connections));
    answered.current?.focus({ preventScroll: true });
    change(to);
  };

  const renderField = (spec: YamataNumericFieldSpec) => (
    <TextField
      key={spec.key}
      label={spec.label}
      type="number"
      inputMode={spec.integer ? 'numeric' : 'decimal'}
      min={spec.min}
      max={spec.max}
      step={spec.step}
      className={cn('tabular-nums', spec.key === 'stat_inflight' && notice?.raised && 'border-warn')}
      value={currentDraft[spec.key]}
      onChange={(e) => setNumeric(spec.key, e.target.value)}
      onBlur={() => setForm((prev) => prev && leaveNumbers(prev, connections))}
      hint={spec.hint(defaults)}
      error={errors[spec.key]}
    />
  );

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (notice) return;
    const checked = validateYamataTuningDraft(currentDraft);
    setErrors(checked.errors);
    if (!checked.parsed) {
      setResult({ phase: 'done', ok: false, text: 'Fix the highlighted values before saving.' });
      return;
    }

    setUndoSettings(null);
    setBusyText('Saving…');
    setResult({ phase: 'busy' });
    try {
      const updated = await saveYamataTuning(checked.parsed);
      onUpdated(updated);
      setForm((prev) => savedForm(prev, updated.settings));
      setResult({ phase: 'done', ok: true, text: 'Saved', warning: updated.warning });
    } catch (err) {
      setResult({ phase: 'done', ok: false, text: (err as Error).message });
    }
  };

  const onReset = async () => {
    const previous = Object.keys({ ...load.state.overrides, ...load.state.unshown }).length > 0 ? settingsToRestore(load.state) : null;
    setErrors({});
    setBusyText('Resetting…');
    setResult({ phase: 'busy' });
    try {
      const updated = await resetYamataTuning();
      onUpdated(updated);
      setForm(savedForm(null, updated.settings));
      setUndoSettings(previous);
      setResult({ phase: 'done', ok: true, text: 'Reset to defaults', warning: updated.warning });
    } catch (err) {
      setResult({ phase: 'done', ok: false, text: (err as Error).message });
    }
  };

  const onUndo = async () => {
    if (!undoSettings) return;
    setErrors({});
    setBusyText('Restoring…');
    setResult({ phase: 'busy' });
    try {
      const restored = await saveYamataTuning(undoSettings);
      onUpdated(restored);
      setForm(savedForm(null, restored.settings));
      setUndoSettings(null);
      setResult({ phase: 'done', ok: true, text: 'Restored previous settings', warning: restored.warning });
    } catch (err) {
      setResult({ phase: 'done', ok: false, text: (err as Error).message });
    }
  };

  // Under both numbers, so it moves nothing that is typed in. The line's longest words lie unseen in its place: what is
  // below stays put too while the line changes, at any width.
  const reach = forewatchReach(currentDraft, connections);
  const Icon = notice ? CircleAlert : reach?.reached ? CircleCheck : Info;
  const underThePair = (
    // The Status page's verdict: a soft ground, its edge and shape in the state's colour, and the words that say it.
    <div
      ref={answered}
      tabIndex={-1}
      className={cn(
        'flex min-w-0 flex-wrap items-start gap-x-4 gap-y-2 rounded-md border border-l-4 border-border py-2.5 pr-3 pl-4 font-medium sm:col-span-2',
        notice
          ? 'border-l-warn bg-warn-soft text-warn'
          : reach?.reached
            ? 'border-l-ok bg-ok-soft text-ok'
            : 'border-l-accent bg-accent-soft text-accent-text',
        !notice && !reach && 'invisible',
      )}
    >
      <span className={cn('flex min-w-0 items-start gap-1.5', notice && 'flex-[1_1_220px] sm:self-center')}>
        <Icon aria-hidden size={16} strokeWidth={2.25} className="mt-[2px] shrink-0" />
        {notice ? (
          <span>{notice.text}</span>
        ) : (
          <span
            data-longest={forewatchLine({ ...currentDraft, check_ahead_inflight: '1000', stat_inflight: '100' }, connections ?? 50)}
            className="grid after:invisible after:col-start-1 after:row-start-1 after:content-[attr(data-longest)]"
          >
            {reach && (
              <span className="col-start-1 row-start-1">
                Up to <b className="font-bold">{reach.pieces}</b> at once: {reach.sum}.
              </span>
            )}
          </span>
        )}
      </span>
      {notice && (
        <span className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button kind="primary" className="min-h-11" onClick={() => answer((prev) => keepRaise(prev, connections))}>
            {notice.keep}
          </Button>
          <Button kind="quiet" className="min-h-11" onClick={() => answer(goBack)}>
            Go back
          </Button>
        </span>
      )}
    </div>
  );

  return (
    <form noValidate className="flex flex-col gap-4 p-4" onSubmit={onSubmit}>
      {YAMATA_TUNING_GROUPS.map((group) => (
        <SectionGroup key={group.id} title={group.title} note={group.note} searchTarget={group.id === 'forewatch' ? group.id : undefined}>
          {group.onOff && (
            // On, the soft cyan row from edge to edge that a chosen one has on the Playback page.
            <div className={cn('-mx-4 px-4 py-2.5', currentDraft.check_ahead && 'bg-accent-soft')}>
              <Toggle
                label={group.onOff.label}
                note={group.onOff.note}
                checked={currentDraft.check_ahead}
                onChange={(on) => change((prev) => switchForewatch(prev, on, connections))}
              />
            </div>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {fieldsShown(group, currentDraft).map((spec) => (
              <Fragment key={spec.key}>
                {renderField(spec)}
                {spec.key === 'stat_inflight' && currentDraft.check_ahead && connections !== null && underThePair}
              </Fragment>
            ))}
          </div>
        </SectionGroup>
      ))}
      <p role="status" aria-live="polite" className="sr-only">
        {said}
      </p>

      <FormFooter result={result} busyText={busyText}>
        <Button kind="primary" type="submit" disabled={busy || notice !== null} aria-describedby={notice ? 'forewatch-choose' : undefined}>
          Save
        </Button>
        <Button kind="secondary" type="button" onClick={onReset} disabled={busy}>
          Reset to defaults
        </Button>
        {undoSettings && (
          <Button kind="quiet" type="button" onClick={onUndo} disabled={busy}>
            Undo<span className="sr-only"> reset to defaults</span>
          </Button>
        )}
        {notice && (
          <span id="forewatch-choose" className="text-[13px] font-medium">
            {choose}
          </span>
        )}
      </FormFooter>
    </form>
  );
}
