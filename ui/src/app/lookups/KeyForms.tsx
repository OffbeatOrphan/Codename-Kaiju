// The TMDB and TVDB key forms, for setup's Connect step and the Indexers page's Title lookups: numbered steps to
// get the key, the key (and for TVDB a subscriber PIN), then one Save and test. Codename: Kaiju tests the key and says the
// result in words beside the button; only a key that works is saved. What was typed stays when the test fails.
// The key fields carry the search box's targets `tmdb-key` and `tvdb-key`, for the Indexers page's entries.
import { useEffect, useState, type FormEvent } from 'react';
import { Button, FormFooter, StateLine, TextField, type SaveResult } from '@/components/form';
import { Steps } from '@/components/Steps';
import { loadLookups, saveKey, tmdbSteps, tvdbSteps, type LookupsView } from './lookups';

/** The saved state of the keys, or the reason it couldn't be read. */
function useSaved(): { saved: LookupsView | null; loading: string | null } {
  const [saved, setSaved] = useState<LookupsView | null>(null);
  const [loading, setLoading] = useState<string | null>('Loading what you saved…');
  useEffect(() => {
    let live = true;
    void loadLookups().then((r) => {
      if (!live) return;
      if ('error' in r) return setLoading(r.error);
      setSaved(r);
      setLoading(null);
    });
    return () => {
      live = false;
    };
  }, []);
  return { saved, loading };
}

function Loading({ text }: { text: string }) {
  return (
    <div role="status" className="py-1">
      <StateLine tone={text.startsWith('Loading') ? 'checking' : 'danger'}>{text}</StateLine>
    </div>
  );
}

const SAVED: SaveResult = { phase: 'done', ok: true, text: 'Saved after a passing test' };

/** `onResult` hears each Save and test's outcome (true: saved). */
export function TmdbForm({ onResult }: { onResult?: (passed: boolean) => void }) {
  const { saved, loading } = useSaved();
  const [key, setKey] = useState('');
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const hasKey = !!saved?.tmdb.saved || (result.phase === 'done' && result.ok);
  useEffect(() => {
    if (saved?.tmdb.saved) setResult(SAVED);
  }, [saved]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!key.trim()) return setError(hasKey ? 'Paste a new key to change the saved one.' : 'Paste your TMDB key first.');
    setError(undefined);
    setResult({ phase: 'busy' });
    const r = await saveKey('tmdb', { key });
    setResult({ phase: 'done', ok: r.ok, text: r.message });
    onResult?.(r.ok);
  };

  if (loading) return <Loading text={loading} />;
  return (
    <>
      <Steps steps={tmdbSteps} />
      <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
        <TextField
          label="API Read Access Token"
          data-search-target="tmdb-key"
          type="password"
          autoComplete="off"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={hasKey ? 'Saved; paste a new key to change it' : undefined}
          hint="The long one that starts with eyJ. The shorter API Key works too."
          error={error}
        />
        <FormFooter result={result} busyText="Asking TMDB…">
          <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
            Save and test
          </Button>
        </FormFooter>
      </form>
    </>
  );
}

/** `onResult` hears each Save and test's outcome (true: saved). */
export function TvdbForm({ onResult }: { onResult?: (passed: boolean) => void }) {
  const { saved, loading } = useSaved();
  const [key, setKey] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const hasKey = !!saved?.tvdb.saved || (result.phase === 'done' && result.ok);
  useEffect(() => {
    if (saved?.tvdb.saved) setResult(SAVED);
  }, [saved]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!key.trim()) return setError(hasKey ? 'Paste a new key to change the saved one.' : 'Paste your TVDB key first.');
    setError(undefined);
    setResult({ phase: 'busy' });
    const r = await saveKey('tvdb', { key, pin });
    setResult({ phase: 'done', ok: r.ok, text: r.message });
    onResult?.(r.ok);
  };

  if (loading) return <Loading text={loading} />;
  return (
    <>
      <Steps steps={tvdbSteps} />
      <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_200px]">
          <TextField
            label="TVDB key"
            data-search-target="tvdb-key"
            type="password"
            autoComplete="off"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={hasKey ? 'Saved; paste a new key to change it' : undefined}
            error={error}
          />
          <TextField
            label="PIN (subscriber keys only)"
            inputMode="numeric"
            autoComplete="off"
            className="tabular-nums"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
        </div>
        <FormFooter result={result} busyText="Asking TVDB…">
          <Button type="submit" disabled={result.phase === 'busy'}>
            Save and test
          </Button>
        </FormFooter>
      </form>
    </>
  );
}
