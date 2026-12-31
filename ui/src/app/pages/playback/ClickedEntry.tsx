// What happens after a click on a list entry whose Source fails or is slow. The choice saves at once and, as a
// SavingSwitch does, shows what Codename: Kaiju has saved; the seconds are typed, then saved by their button. With Stop
// nothing is prepared beside a slow Source, so the seconds are not shown.
import { useState, type FormEvent } from 'react';
import { row } from '@/components/layout';
import { Button, FormFooter, StateLine, TextField, type SaveResult } from '@/components/form';
import { cn } from '@/lib/utils';
import { saveClickedFails, saveSlowClickSeconds, type Playback } from './api';
import { SLOW_CLICK } from './slowClick';

const CHOICES: { value: Playback['clickedFails']; name: string; how: string }[] = [
  { value: 'pulse-hunt', name: 'Pulse Hunt takes over', how: 'Plays the Source Pulse Hunt has ready, or the next good one it finds' },
  { value: 'stop', name: 'Stop', how: 'Nothing else plays: you get the “Stream Unavailable” video, go back and pick again' },
];

type Props = { playback: Playback; setPlayback: (p: Playback) => void };

export function ClickedEntry({ playback, setPlayback }: Props) {
  const [saving, setSaving] = useState<SaveResult>({ phase: 'idle' });
  // Held here, not in SlowClick, so that seconds typed but not saved are still there after Stop and back.
  const [seconds, setSeconds] = useState(String(playback.slowClickSeconds));
  const pick = async (value: Playback['clickedFails']) => {
    if (saving.phase === 'busy' || value === playback.clickedFails) return;
    setSaving({ phase: 'busy' });
    try {
      setPlayback(await saveClickedFails(value));
      setSaving({ phase: 'done', ok: true, text: 'Saved' });
    } catch (e) {
      setSaving({ phase: 'done', ok: false, text: `Not saved: ${(e as Error).message}` });
    }
  };
  return (
    <div data-search-target="clicked-entry">
      <p className="m-0 border-b border-border px-4 py-3 font-semibold" id="clicked-fails">
        When the Source you clicked fails
      </p>
      <div role="radiogroup" aria-labelledby="clicked-fails">
        {CHOICES.map(({ value, name, how }) => (
          <label key={value} className={cn(row, 'flex cursor-pointer items-center gap-3 has-[:checked]:bg-accent-soft')}>
            <input
              type="radio"
              name="clicked-fails"
              value={value}
              checked={playback.clickedFails === value}
              onChange={() => void pick(value)}
              aria-describedby={`clicked-fails-${value}-how`}
              className="size-4 shrink-0 cursor-pointer accent-accent"
            />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-semibold">{name}</span>
              <span id={`clicked-fails-${value}-how`} className="text-[13px] text-text-muted">
                {how}
              </span>
            </span>
          </label>
        ))}
      </div>
      <SavedLine result={saving} />
      {playback.clickedFails === 'pulse-hunt' && <SlowClick draft={seconds} setDraft={setSeconds} setPlayback={setPlayback} />}
    </div>
  );
}

/** How the choice's save went, in a row of its own under the choices, as SavingSwitch says it. */
function SavedLine({ result }: { result: SaveResult }) {
  return (
    <div role="status" aria-live="polite" className={cn('flex justify-end text-[13px]', result.phase !== 'idle' && 'px-4 py-2')}>
      {result.phase === 'busy' && <StateLine tone="checking">Saving…</StateLine>}
      {result.phase === 'done' && <StateLine tone={result.ok ? 'ok' : 'danger'}>{result.text}</StateLine>}
    </div>
  );
}

type SlowClickProps = Pick<Props, 'setPlayback'> & { draft: string; setDraft: (seconds: string) => void };

/** How long a slow clicked Source is waited for alone. */
function SlowClick({ draft, setDraft, setPlayback }: SlowClickProps) {
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const seconds = draft.trim() === '' ? NaN : Number(draft);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > SLOW_CLICK.maxSeconds) {
      setError(`Must be a whole number from 0 to ${SLOW_CLICK.maxSeconds}.`);
      setResult({ phase: 'done', ok: false, text: 'Not saved' });
      return;
    }
    setResult({ phase: 'busy' });
    try {
      const saved = await saveSlowClickSeconds(seconds);
      setPlayback(saved);
      setDraft(String(saved.slowClickSeconds));
      setResult({ phase: 'done', ok: true, text: 'Saved' });
    } catch (err) {
      setResult({ phase: 'done', ok: false, text: `Not saved: ${(err as Error).message}` });
    }
  };
  return (
    <form noValidate className="flex flex-col gap-4 border-t border-border p-4" onSubmit={onSubmit}>
      <TextField
        label="Seconds to wait for a slow Source"
        type="number"
        inputMode="numeric"
        min={0}
        max={SLOW_CLICK.maxSeconds}
        step={1}
        className="max-w-40 tabular-nums"
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          setError(undefined);
          if (result.phase === 'done') setResult({ phase: 'idle' });
        }}
        hint={`Default: ${SLOW_CLICK.defaultSeconds}. If the Source you clicked isn't ready by then, Pulse Hunt gets its next one ready beside it, and whichever is ready first plays. That uses more indexer downloads, and the one that plays can be a lesser copy. 0 waits only for the one you clicked.`}
        error={error}
      />
      <FormFooter result={result} busyText="Saving…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Save
        </Button>
      </FormFooter>
    </form>
  );
}
