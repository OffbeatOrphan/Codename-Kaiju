// The Biomes as cards: the default first, wide, with its Default tag, and every added one under it. A card opens that
// Biome's questions wherever it is pressed; its Details (when it was made, its link's last use, its own note), Rename
// (the default too) and Delete (never the default, asked first) lie above that and do only their own thing. Add asks for
// a name, then goes to the questions, which make the Biome once they are all answered.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Info, Plus } from 'lucide-react';
import { Dialog } from '@/components/Dialog';
import { DefaultTag } from '@/components/DefaultTag';
import { Button, StateLine, TextField } from '@/components/form';
import { cn } from '@/lib/utils';
import { changeProfile, deleteProfile, suggestName, when, type Profile } from '@/biome/profiles';

const lastUse = (p: Profile) => (p.lastUsedAt ? `Link last used ${when(p.lastUsedAt)}` : 'Link never used yet');

type Open = { what: 'add' } | { what: 'rename' | 'details' | 'delete'; biome: Profile } | null;

export function BiomeCards({ biomes, onChanged, onDeleted }: { biomes: Profile[]; onChanged: (p: Profile) => void; onDeleted: (key: string) => void }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState<Open>(null);
  // Keep the last one while a dialog closes, so its words don't vanish mid-fade.
  const last = useRef<Open>(null);
  if (open) last.current = open;
  const shown = open ?? last.current;
  const close = () => setOpen(null);
  // The button that opened the dialog: focus goes back to it when the dialog closes, for a keyboard user.
  const opener = useRef<HTMLElement | null>(null);
  const openFrom = (o: Open, from: EventTarget) => {
    opener.current = from as HTMLElement;
    setOpen(o);
  };
  // After a Delete, the button that opened it is gone with its Biome: focus goes to Add a Biome, which stays.
  const addButton = useRef<HTMLButtonElement>(null);

  return (
    <div className="min-w-0">
      <ul aria-label="Biomes" data-search-target="biomes" className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2">
        {biomes.map((p) => (
          <Card key={p.key} p={p} open={(what, from) => openFrom({ what, biome: p }, from)} />
        ))}
      </ul>
      <div className="mt-3">
        <Button ref={addButton} data-search-target="add-biome" onClick={(e) => openFrom({ what: 'add' }, e.currentTarget)}>
          <Plus aria-hidden size={16} />
          Add a Biome
        </Button>
      </div>

      <Dialog finalFocus={opener} open={open?.what === 'add'} onClose={close} title="Add a Biome">
        {shown?.what === 'add' && (
          <AddForm taken={biomes.map((p) => p.name)} onCancel={close} onNamed={(name) => void navigate(`/biomes/new?name=${encodeURIComponent(name)}`)} />
        )}
      </Dialog>
      {shown && shown.what !== 'add' && (
        <>
          <Dialog finalFocus={opener} open={open?.what === 'rename'} onClose={close} title={`Rename ${shown.biome.name}`}>
            {shown.what === 'rename' && <RenameForm p={shown.biome} onCancel={close} onSaved={(p) => { close(); onChanged(p); }} />}
          </Dialog>
          <Dialog finalFocus={opener} open={open?.what === 'details'} onClose={close} title={shown.biome.name} description={shown.biome.default ? 'The default Biome: the link set up first. It is never deleted.' : 'An added Biome, with its own install link.'}>
            {shown.what === 'details' && <Details p={shown.biome} onSaved={onChanged} onClose={close} />}
          </Dialog>
          <Dialog finalFocus={opener} open={open?.what === 'delete'} onClose={close} title={`Delete ${shown.biome.name}?`}>
            {shown.what === 'delete' && <DeleteForm p={shown.biome} onCancel={close} onDeleted={() => { opener.current = addButton.current; close(); onDeleted(shown.biome.key); }} />}
          </Dialog>
        </>
      )}
    </div>
  );
}

function Card({ p, open }: { p: Profile; open: (what: 'rename' | 'details' | 'delete', from: EventTarget) => void }) {
  return (
    <li
      title={`Created ${when(p.createdAt)}\n${lastUse(p)}`}
      className={cn(
        'group relative flex min-w-0 flex-col gap-2 rounded-md border px-4 py-3 hover:border-accent',
        p.default ? 'border-border-strong bg-accent-soft sm:col-span-2' : 'border-border bg-surface',
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        {/* Its ::after covers the card, so all of it is one link. */}
        <Link
          to={`/biomes/${p.default ? 'default' : encodeURIComponent(p.key)}`}
          className="font-display min-h-8 min-w-0 flex-1 text-[17px] leading-6 font-bold break-words text-text no-underline decoration-1 underline-offset-[3px] group-hover:underline after:absolute after:inset-0"
        >
          {p.name}
        </Link>
        {p.default && <DefaultTag className="mt-1" />}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="min-w-[200px] flex-1 font-semibold text-accent-text">Configure how movies and shows look here</span>
        <span className="relative z-10 flex flex-wrap items-center gap-x-4 gap-y-1">
          <Button kind="quiet" aria-label={`Details of ${p.name}`} onClick={(e) => open('details', e.currentTarget)}>
            <Info aria-hidden size={14} />
            Details
          </Button>
          <Button kind="quiet" aria-label={`Rename ${p.name}`} onClick={(e) => open('rename', e.currentTarget)}>
            Rename
          </Button>
          {!p.default && (
            <Button kind="quiet" aria-label={`Delete ${p.name}`} onClick={(e) => open('delete', e.currentTarget)}>
              Delete
            </Button>
          )}
        </span>
      </div>
    </li>
  );
}

/** The form's end: its buttons, then what happened in words (an error, or `line`: a save's outcome). */
function Footer({ children, error, line }: { children: React.ReactNode; error?: string; line?: { ok: boolean; text: string } }) {
  return (
    <div className="-mx-6 -mb-5 mt-1 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-raised px-6 py-2.5">
      {children}
      <div role="status" aria-live="polite" className="min-w-0 text-[14px]">
        {error && <StateLine tone="danger">{error}</StateLine>}
        {line && <StateLine tone={line.ok ? 'ok' : 'danger'}>{line.text}</StateLine>}
      </div>
    </div>
  );
}

/** Add's first half: the name. Nothing is made here: the questions come next, and the Biome after the last one. */
function AddForm({ taken, onNamed, onCancel }: { taken: string[]; onNamed: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [hint, setHint] = useState('A kaiju name is filled in: keep it or type your own. At most 40 characters.');
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    suggestName().then(
      (n) => live && setName((typed) => typed || n),
      () => live && setHint('Type a name for it. At most 40 characters.'),
    );
    return () => {
      live = false;
    };
  }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const typed = name.trim();
    // Said now, not by the server's refusal after eight questions.
    if (!typed) return setError('Give the Biome a name.');
    if (taken.some((t) => t.toLowerCase() === typed.toLowerCase())) return setError(`There is already a Biome named "${typed}".`);
    onNamed(typed);
  };
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <TextField
        label="Name"
        autoComplete="off"
        autoFocus
        maxLength={40}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setError(undefined);
        }}
        hint={hint}
        error={error}
      />
      <Footer>
        <Button kind="primary" type="submit">
          Add
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </Footer>
    </form>
  );
}

function RenameForm({ p, onSaved, onCancel }: { p: Profile; onSaved: (p: Profile) => void; onCancel: () => void }) {
  const [name, setName] = useState(p.name);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      onSaved(await changeProfile(p.key, { name }));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <TextField
        label="Name"
        autoComplete="off"
        autoFocus
        maxLength={40}
        value={name}
        onChange={(e) => setName(e.target.value)}
        hint={p.default ? 'At most 40 characters. It stays the default, whatever its name.' : 'At most 40 characters. Its install link stays the same.'}
        error={error}
      />
      <Footer>
        <Button kind="primary" type="submit" disabled={busy}>
          Rename
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </Footer>
    </form>
  );
}

function Details({ p, onSaved, onClose }: { p: Profile; onSaved: (p: Profile) => void; onClose: () => void }) {
  const id = useId();
  const [note, setNote] = useState(p.note ?? '');
  const [state, setState] = useState<{ phase: 'idle' | 'busy' } | { phase: 'done'; ok: boolean; text: string }>({ phase: 'idle' });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setState({ phase: 'busy' });
    try {
      const saved = await changeProfile(p.key, { note });
      setNote(saved.note ?? '');
      setState({ phase: 'done', ok: true, text: 'Note saved' });
      onSaved(saved);
    } catch (err) {
      setState({ phase: 'done', ok: false, text: `Not saved: ${(err as Error).message}` });
    }
  };
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="font-semibold">Created</dt>
        <dd className="m-0">{when(p.createdAt)}</dd>
        <dt className="font-semibold">Link last used</dt>
        <dd className="m-0">{p.lastUsedAt ? when(p.lastUsedAt) : 'Never used yet'}</dd>
      </dl>
      <div className="flex min-w-0 flex-col gap-1.5">
        <label htmlFor={id} className="text-[13px] font-semibold">
          Note
        </label>
        <textarea
          id={id}
          rows={3}
          maxLength={1000}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            if (state.phase === 'done') setState({ phase: 'idle' });
          }}
          aria-describedby={`${id}-hint`}
          className="w-full min-w-0 resize-y rounded-sm border border-border-strong bg-surface px-3 py-2 text-[14px] text-text"
        />
        <p id={`${id}-hint`} className="m-0 text-[13px] text-text-muted">
          Optional, in your own words: which screen it is for, say. At most 1000 characters.
        </p>
      </div>
      <Footer line={state.phase === 'done' ? state : undefined}>
        <Button kind="primary" type="submit" disabled={state.phase === 'busy'}>
          Save note
        </Button>
        <Button onClick={onClose}>Close</Button>
      </Footer>
    </form>
  );
}

function DeleteForm({ p, onCancel, onDeleted }: { p: Profile; onCancel: () => void; onDeleted: () => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      await deleteProfile(p.key);
      onDeleted();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0">Any player that uses its link will show no list until you install another Biome's link on it.</p>
      <p className="m-0 text-text-muted">{p.lastUsedAt ? `Its link was last used ${when(p.lastUsedAt)}.` : 'Its link has never been used.'}</p>
      <Footer error={error}>
        <Button kind="danger" onClick={go} disabled={busy}>
          Delete {p.name}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </Footer>
    </div>
  );
}
