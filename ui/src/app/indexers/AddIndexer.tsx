// Adding an indexer, for setup's Connect step and the Indexers page: pick one from the presets (its address is
// filled in) or enter it manually, paste the key, then Add and run a test search. Codename: Kaiju searches the indexer with
// the key and adds it only when that works, saying the result in words; what was typed stays when it fails.
import { useState, type FormEvent } from 'react';
import { Button, FormFooter, TextField, type SaveResult } from '@/components/form';
import { PresetPicker } from './PresetPicker';
import { addIndexer, type Preset } from './indexers';

function KeyForm({ pick, onBack, onAdded, onFailed }: { pick: Preset | 'manual'; onBack: () => void; onAdded: (message: string) => void; onFailed: () => void }) {
  const manual = pick === 'manual';
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [errors, setErrors] = useState<{ name?: string; url?: string; apiKey?: string }>({});
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const bad = {
      name: manual && !name.trim() ? 'Give the indexer a name.' : undefined,
      url: manual && !/^https?:\/\/\S+$/i.test(url.trim()) ? 'The full web address, like https://indexer.example/api.' : undefined,
      apiKey: apiKey.trim() ? undefined : 'Paste your API key from the indexer.',
    };
    setErrors(bad);
    if (bad.name || bad.url || bad.apiKey) return;
    setResult({ phase: 'busy' });
    const r = await addIndexer(manual ? { name, url, apiKey } : { name: pick.name, url: pick.url, apiKey, website: pick.website });
    setResult({ phase: 'done', ok: r.ok, text: r.message });
    if (r.ok) onAdded(r.message);
    else onFailed();
  };

  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-sm bg-raised px-3.5 py-2.5">
        <span className="min-w-0 break-words">
          <span className="font-semibold">{manual ? 'Entered manually' : pick.name}</span>
          {!manual && <span className="text-[13px] text-text-muted"> {pick.url}</span>}
        </span>
        <Button kind="quiet" onClick={onBack}>
          Choose another
        </Button>
      </div>
      {manual && (
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Name" autoComplete="off" autoFocus value={name} onChange={(e) => setName(e.target.value)} error={errors.name} />
          <TextField
            label="API address"
            autoComplete="off"
            placeholder="https://indexer.example/api"
            hint="Its Newznab address, usually ending in /api."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            error={errors.url}
          />
        </div>
      )}
      <TextField
        label="API key"
        type="password"
        autoComplete="off"
        autoFocus={!manual}
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
        error={errors.apiKey}
        hint={
          manual ? (
            'On the indexer’s profile or API page.'
          ) : (
            <>
              On{' '}
              <a href={pick.website} target="_blank" rel="noreferrer" className="font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2">
                your {pick.name} profile<span className="sr-only"> (opens in a new tab)</span>
              </a>
              .
            </>
          )
        }
      />
      <FormFooter result={result} busyText="Running a test search…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Add and run a test search
        </Button>
      </FormFooter>
    </form>
  );
}

/** The preset list, then the key form for the one picked. `onAdded` hears the result in words after a passing test. */
export function AddIndexer({ onAdded, onFailed = () => {}, autoFocus }: { onAdded: (message: string) => void; onFailed?: () => void; autoFocus?: boolean }) {
  const [pick, setPick] = useState<Preset | 'manual' | null>(null);
  // "Choose another" removes the button that had focus: the preset search takes it back.
  const [back, setBack] = useState(false);
  if (pick === null) return <PresetPicker onPick={setPick} onManual={() => setPick('manual')} autoFocus={autoFocus || back} />;
  const goBack = () => {
    setBack(true);
    setPick(null);
  };
  return <KeyForm key={pick === 'manual' ? 'manual' : pick.name} pick={pick} onBack={goBack} onAdded={onAdded} onFailed={onFailed} />;
}
