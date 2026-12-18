// The Results page's Device profiles: the default first, in its own wider box with a Default tag, and every added
// profile under it. Picking one shows its three Results settings below. Add (a kaiju name filled in), Rename (the
// default too), Delete (never the default, asked first), and each profile's details (when it was made and its link last
// used, on hover or by its Details button) with its own note.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, Info, Plus } from 'lucide-react';
import { Dialog } from '@/components/Dialog';
import { DefaultTag } from '@/components/DefaultTag';
import { Button, StateLine, TextField } from '@/components/form';
import { cn } from '@/lib/utils';
import { addProfile, changeProfile, deleteProfile, suggestName, when, type Profile } from './profiles';

const lastUse = (p: Profile) => (p.lastUsedAt ? `Link last used ${when(p.lastUsedAt)}` : 'Link never used yet');

type Open = { what: 'add' } | { what: 'rename' | 'details' | 'delete'; profile: Profile } | null;

export function Profiles({
  profiles, picked, unsaved, onPick, onAdded, onChanged, onDeleted,
}: {
  profiles: Profile[];
  picked: string;
  /** The keys of the profiles with unsaved changes. */
  unsaved: Set<string>;
  onPick: (key: string) => void;
  onAdded: (p: Profile) => void;
  onChanged: (p: Profile) => void;
  onDeleted: (key: string) => void;
}) {
  const hid = useId();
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
  const defaultName = profiles.find((p) => p.default)?.name ?? 'the default';
  // After a Delete, the button that opened it is gone with its profile: focus goes to Add a profile, which stays.
  const addButton = useRef<HTMLButtonElement>(null);

  return (
    <section aria-labelledby={hid} className="min-w-0" data-search-target="results-profiles">
      <div className="mb-2 flex min-h-7 flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={hid} className="m-0 text-[17px] leading-6 font-bold">
          Biomes
        </h2>
        <span className="min-w-0 text-[13px] text-text-muted">One per screen, each with its own install link; pick one to set its list</span>
      </div>
      <ul aria-label="Biomes" className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2">
        {profiles.map((p) => (
          <ProfileBox key={p.key} p={p} picked={p.key === picked} unsaved={unsaved.has(p.key)} onPick={() => onPick(p.key)} open={(what, from) => openFrom({ what, profile: p }, from)} />
        ))}
      </ul>
      <div className="mt-3">
        <Button ref={addButton} onClick={(e) => openFrom({ what: 'add' }, e.currentTarget)}>
          <Plus aria-hidden size={16} />
          Add a profile
        </Button>
      </div>

      <Dialog finalFocus={opener} open={open?.what === 'add'} onClose={close} title="Add a profile" description={`It starts from Codename: Kaiju's own defaults, not from ${defaultName}'s settings, and gets its own install link.`}>
        {shown?.what === 'add' && <AddForm onCancel={close} onAdded={(p) => { close(); onAdded(p); }} />}
      </Dialog>
      {shown && shown.what !== 'add' && (
        <>
          <Dialog finalFocus={opener} open={open?.what === 'rename'} onClose={close} title={`Rename ${shown.profile.name}`}>
            {shown.what === 'rename' && <RenameForm p={shown.profile} onCancel={close} onSaved={(p) => { close(); onChanged(p); }} />}
          </Dialog>
          <Dialog finalFocus={opener} open={open?.what === 'details'} onClose={close} title={shown.profile.name} description={shown.profile.default ? 'The default profile: the link set up first. It is never deleted.' : 'An added profile, with its own install link.'}>
            {shown.what === 'details' && <Details p={shown.profile} onSaved={onChanged} onClose={close} />}
          </Dialog>
          <Dialog finalFocus={opener} open={open?.what === 'delete'} onClose={close} title={`Delete ${shown.profile.name}?`}>
            {shown.what === 'delete' && <DeleteForm p={shown.profile} unsaved={unsaved.has(shown.profile.key)} onCancel={close} onDeleted={() => { opener.current = addButton.current; close(); onDeleted(shown.profile.key); }} />}
          </Dialog>
        </>
      )}
    </section>
  );
}

function ProfileBox({ p, picked, unsaved, onPick, open }: { p: Profile; picked: boolean; unsaved: boolean; onPick: () => void; open: (what: 'rename' | 'details' | 'delete', from: EventTarget) => void }) {
  return (
    <li
      title={`Created ${when(p.createdAt)}\n${lastUse(p)}`}
      className={cn(
        'flex min-w-0 flex-col gap-2 rounded-md border px-4 py-3',
        // The default's own colour is its fill: the cyan ring alone says which one is picked.
        p.default ? 'border-border-strong bg-accent-soft sm:col-span-2' : 'border-border bg-surface',
        picked && 'shadow-[0_0_0_2px_var(--accent-text)]',
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <button
          type="button"
          aria-pressed={picked}
          onClick={onPick}
          className="min-h-8 min-w-0 flex-1 cursor-pointer rounded-sm bg-transparent p-0 text-left text-[17px] leading-6 font-bold break-words text-text"
        >
          {p.name}
        </button>
        {p.default && <DefaultTag className="mt-1" />}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
        {picked ? (
          <span className="inline-flex items-center gap-1 font-semibold text-accent-text">
            <Check aria-hidden size={16} strokeWidth={2.5} />
            Its settings are below
          </span>
        ) : (
          <span className="text-text-muted">Pick it to see its settings</span>
        )}
        {unsaved && <StateLine tone="warn">Changed, not saved</StateLine>}
        <span className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1">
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

function AddForm({ onAdded, onCancel }: { onAdded: (p: Profile) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [hint, setHint] = useState('A kaiju name is filled in: keep it or type your own. At most 40 characters.');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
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
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      onAdded(await addProfile(name));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <TextField label="Name" autoComplete="off" autoFocus maxLength={40} value={name} onChange={(e) => setName(e.target.value)} hint={hint} error={error} />
      <Footer>
        <Button kind="primary" type="submit" disabled={busy}>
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

function DeleteForm({ p, unsaved, onCancel, onDeleted }: { p: Profile; unsaved: boolean; onCancel: () => void; onDeleted: () => void }) {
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
      <p className="m-0">Any player that uses this profile's link will show no list until you install another profile's link on it.</p>
      <p className="m-0 text-text-muted">{p.lastUsedAt ? `Its link was last used ${when(p.lastUsedAt)}.` : 'Its link has never been used.'}</p>
      {unsaved && <p className="m-0 text-text-muted">Its unsaved changes go too.</p>}
      <Footer error={error}>
        <Button kind="danger" onClick={go} disabled={busy}>
          Delete {p.name}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </Footer>
    </div>
  );
}
