// Editable raw Yamata Reactor tuning numbers, on the Usenet page and in the Playback page's Yamata Reactor section.
// Omits the saved numbers the Yamata Reactor does not use, so every shown setting takes effect.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Block } from '@/components/layout';
import { Button, FormFooter, StateLine, TextField, Toggle, type SaveResult } from '@/components/form';
import { resetYamataTuning, saveYamataTuning } from './yamataReactorApi';
import {
  YAMATA_TUNING_GROUPS,
  settingsToRestore,
  toYamataTuningDraft,
  validateYamataTuningDraft,
  type YamataNumericFieldSpec,
  type YamataTuningDraft,
  type YamataTuningFieldErrors,
  type YamataTuningNumericKey,
  type YamataTuningState,
} from './yamataReactorModel';

export type YamataTuningLoad =
  | { phase: 'loading' }
  | { phase: 'failed'; why: string }
  | { phase: 'ready'; state: YamataTuningState };

function SectionGroup({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4 first:border-t-0 first:pt-0">
      <h3 className="m-0 text-[13px] font-semibold text-text-muted">{title}</h3>
      {note && <p className="m-0 text-[13px] text-text-muted">{note}</p>}
      {children}
    </div>
  );
}

interface TuningProps {
  load: YamataTuningLoad;
  onUpdated: (state: YamataTuningState) => void;
}

export function YamataReactorTuning(props: TuningProps) {
  return (
    <Block title="Yamata Reactor tuning" note="Playing always comes first">
      <YamataReactorTuningForm {...props} />
    </Block>
  );
}

/** The form alone, for a page with a section of its own around it. */
export function YamataReactorTuningForm({ load, onUpdated }: TuningProps) {
  const [draft, setDraft] = useState<YamataTuningDraft | null>(() =>
    load.phase === 'ready' ? toYamataTuningDraft(load.state.settings) : null,
  );
  const [errors, setErrors] = useState<YamataTuningFieldErrors>({});
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const [busyText, setBusyText] = useState('Saving…');
  const [undoSettings, setUndoSettings] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (load.phase === 'ready') {
      setDraft(toYamataTuningDraft(load.state.settings));
    }
  }, [load]);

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
  const currentDraft = draft ?? toYamataTuningDraft(load.state.settings);

  const { defaults } = load.state;
  const busy = result.phase === 'busy';

  const setNumeric = (key: YamataTuningNumericKey, value: string) => {
    setDraft((prev) => ({ ...(prev ?? currentDraft), [key]: value }));
    setUndoSettings(null);
    if (errors[key]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
    if (result.phase === 'done') setResult({ phase: 'idle' });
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
      className="tabular-nums"
      value={currentDraft[spec.key]}
      onChange={(e) => setNumeric(spec.key, e.target.value)}
      hint={spec.hint(defaults)}
      error={errors[spec.key]}
    />
  );

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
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
      setDraft(toYamataTuningDraft(updated.settings));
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
      setDraft(toYamataTuningDraft(updated.settings));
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
      setDraft(toYamataTuningDraft(restored.settings));
      setUndoSettings(null);
      setResult({ phase: 'done', ok: true, text: 'Restored previous settings', warning: restored.warning });
    } catch (err) {
      setResult({ phase: 'done', ok: false, text: (err as Error).message });
    }
  };

  return (
    <form noValidate className="flex flex-col gap-4 p-4" onSubmit={onSubmit}>
      {YAMATA_TUNING_GROUPS.map((group) => (
        <SectionGroup key={group.id} title={group.title} note={group.note}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {group.id === 'check-ahead' && (
              <div className="flex min-w-0 flex-col">
                <Toggle
                  label="Check ahead while playing"
                  note={`Default: ${defaults.check_ahead ? 'On' : 'Off'}. Keeps checking upcoming pieces on spare connections while you watch; turn off to reduce background checks during playback.`}
                  checked={currentDraft.check_ahead}
                  onChange={(checked) => {
                    setDraft((prev) => ({ ...(prev ?? currentDraft), check_ahead: checked }));
                    setUndoSettings(null);
                    if (result.phase === 'done') setResult({ phase: 'idle' });
                  }}
                />
              </div>
            )}
            {group.fields.map(renderField)}
          </div>
        </SectionGroup>
      ))}

      <FormFooter result={result} busyText={busyText}>
        <Button kind="primary" type="submit" disabled={busy}>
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
      </FormFooter>
    </form>
  );
}
