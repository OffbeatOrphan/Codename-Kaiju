// The Indexers page's dialogs: Edit an indexer (a new address or API key, saved only after a
// passing test search), and a title lookup's key (setup's own TMDB and TVDB forms).
import { useRef, useState, type FormEvent } from 'react';
import { Dialog } from '@/components/Dialog';
import { Button, FormFooter, TextField, type SaveResult } from '@/components/form';
import { TmdbForm, TvdbForm } from '@/lookups/KeyForms';
import { updateIndexer, type IndexerRow } from './api';

function EditForm({ ix, onSaved }: { ix: IndexerRow; onSaved: () => void }) {
  const [url, setUrl] = useState(ix.url);
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim()) return setError(url.trim() === ix.url ? 'Paste the new API key from the indexer.' : 'Paste the API key too: a new address needs its key again.');
    setError(undefined);
    setResult({ phase: 'busy' });
    const r = await updateIndexer(ix.name, { url: url.trim(), apiKey });
    setResult({ phase: 'done', ok: r.ok, text: r.message });
    if (r.ok) onSaved();
  };
  return (
    <form noValidate className="flex flex-col gap-4 [&>:last-child]:-mx-6 [&>:last-child]:-mb-5 [&>:last-child]:px-6" onSubmit={submit}>
      <TextField label="API address" autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} hint="Its Newznab address, usually ending in /api." />
      <TextField
        label="API key"
        type="password"
        autoComplete="off"
        autoFocus
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
        placeholder="Saved; paste a new key to change it"
        hint="On the indexer’s profile or API page. A new address needs its key again."
        error={error}
      />
      <FormFooter result={result} busyText="Running a test search…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Save and run a test search
        </Button>
      </FormFooter>
    </form>
  );
}

export function EditDialog({ ix, onClose, onSaved }: { ix: IndexerRow | null; onClose: () => void; onSaved: () => void }) {
  // Keep the last indexer while the dialog closes, so its words don't vanish mid-fade.
  const last = useRef(ix);
  if (ix) last.current = ix;
  const shown = ix ?? last.current;
  return (
    <Dialog open={!!ix} onClose={onClose} title={shown ? `Edit ${shown.name}` : ''} description="Save runs a test search before anything changes.">
      {shown && <EditForm key={shown.name} ix={shown} onSaved={onSaved} />}
    </Dialog>
  );
}

export function LookupDialog({ which, onClose, onSaved }: { which: 'tmdb' | 'tvdb' | null; onClose: () => void; onSaved: () => void }) {
  const last = useRef(which);
  if (which) last.current = which;
  const shown = which ?? last.current;
  return (
    <Dialog
      open={!!which}
      onClose={onClose}
      wide
      title={shown === 'tvdb' ? 'TVDB key (optional)' : 'TMDB key'}
      description={shown === 'tvdb' ? 'Finds more TV releases. Free for personal use if TVDB approves it.' : 'Needed. Turns a title into the IDs indexers search by.'}
    >
      <div className="flex flex-col gap-5 [&_form>:last-child]:-mx-6 [&_form>:last-child]:-mb-5 [&_form>:last-child]:px-6">
        {shown === 'tvdb' ? <TvdbForm onResult={(ok) => ok && onSaved()} /> : <TmdbForm onResult={(ok) => ok && onSaved()} />}
      </div>
    </Dialog>
  );
}
