// "Forgot your login?" on the sign-in page: a box over the page (never confirm()) that says it
// resets the sign-in and keeps the settings, takes a proof (the recovery key, or the password of any Usenet provider
// Codename: Kaiju holds; "Lost both?" has Codename: Kaiju write a one-time code to its config folder), then lets the viewer set a
// new username and password or turn sign-in off, and signs them in. Wrong answers are said in words by the field.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '@/components/Dialog';
import { Button, StateLine, TextField } from '@/components/form';
import { PasswordField } from '@/components/PasswordField';
import { api } from '@/lib/api';
import { useAuth } from './auth';
import { RecoveryKey } from './RecoveryKey';

type Kind = 'recovery-key' | 'provider-password' | 'code';
type Reply = { ok?: boolean; error?: string; field?: string; token?: string; recoveryKey?: string; signIn?: boolean; message?: string };
const MIN = 4; // the server's MIN_PASSWORD_LENGTH

const LABEL: Record<Kind, string> = {
  'recovery-key': 'Recovery key',
  'provider-password': 'Usenet provider password',
  code: 'Code from config/reset-code.txt',
};

function Choice({ name, value, checked, onPick, label, note }: { name: string; value: string; checked: boolean; onPick: () => void; label: string; note?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5">
      <input type="radio" name={name} value={value} checked={checked} onChange={onPick} className="mt-[3px] size-4 shrink-0 cursor-pointer accent-accent" />
      <span className="flex flex-col">
        <span className="font-semibold">{label}</span>
        {note && <span className="text-[13px] text-text-muted">{note}</span>}
      </span>
    </label>
  );
}

function ForgotBody({ onFinished }: { onFinished: (after: () => void) => void }) {
  const { signedIn, signInTurnedOff } = useAuth();
  const [offersPassword, setOffersPassword] = useState(false);
  const [kind, setKind] = useState<Kind>('recovery-key');
  const [proof, setProof] = useState('');
  const [proofError, setProofError] = useState<string>();
  const [codeSent, setCodeSent] = useState<'no' | 'sent' | string>('no');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<'proof' | 'login' | 'key'>('proof');
  const [off, setOff] = useState(false);
  const [login, setLogin] = useState({ username: '', password: '', again: '' });
  const [loginErrors, setLoginErrors] = useState<Partial<Record<'username' | 'password' | 'again' | 'form', string>>>({});
  const [made, setMade] = useState<{ token: string; key: string } | null>(null);
  const proofField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void api<{ providerPassword?: boolean }>('/api/auth/recovery').then((r) => setOffersPassword(!!r.body.providerPassword));
  }, []);

  const pick = (k: Kind) => {
    setKind(k);
    setProof('');
    setProofError(undefined);
  };

  const sendCode = async () => {
    setBusy(true);
    const r = await api<Reply>('/api/auth/recovery/code', { method: 'POST' });
    setBusy(false);
    if (r.status === 200) {
      setCodeSent('sent');
      pick('code');
      setTimeout(() => proofField.current?.focus());
    } else setCodeSent(r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`);
  };

  const checkProof = async (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation(); // the box is portalled out of the sign-in form, but React still bubbles its submit there
    if (!proof) return setProofError(`Enter the ${LABEL[kind].toLowerCase()}.`);
    setBusy(true);
    const r = await api<Reply>('/api/auth/recovery', { method: 'POST', body: { proof: { kind, value: proof } } });
    setBusy(false);
    if (r.status === 200 && r.body.ok) return setStep('login');
    setProofError(r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`);
  };

  const reset = async (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation(); // the box is portalled out of the sign-in form, but React still bubbles its submit there
    const errors: typeof loginErrors = {};
    if (!off) {
      if (!login.username.trim()) errors.username = 'Choose a username.';
      if (login.password.length < MIN) errors.password = `Use at least ${MIN} characters.`;
      else if (login.again !== login.password) errors.again = "The two passwords don't match.";
    }
    setLoginErrors(errors);
    if (Object.keys(errors).length) return;
    setBusy(true);
    const body = off ? { proof: { kind, value: proof }, signInOff: true } : { proof: { kind, value: proof }, login: { username: login.username, password: login.password } };
    const r = await api<Reply>('/api/auth/recovery', { method: 'POST', body });
    setBusy(false);
    if (r.status === 200 && r.body.ok) {
      if (r.body.signIn === false) return onFinished(signInTurnedOff);
      setMade({ token: r.body.token!, key: r.body.recoveryKey! });
      return setStep('key');
    }
    if (r.body.field === 'proof') {
      setStep('proof');
      return setProofError(r.body.error);
    }
    const field = r.body.field === 'username' || r.body.field === 'password' ? r.body.field : 'form';
    setLoginErrors({ [field]: r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.` });
  };

  if (step === 'key' && made) {
    return (
      <div className="-mx-6 -my-5 flex flex-col">
        <p className="m-0 px-4 pt-4">
          <StateLine tone="ok">Your new login is set. A new recovery key replaces the old one.</StateLine>
        </p>
        <RecoveryKey value={made.key} doneText="I kept it, sign me in" onDone={() => onFinished(() => signedIn(made.token))} />
      </div>
    );
  }

  if (step === 'login') {
    return (
      <form noValidate onSubmit={reset} className="flex flex-col gap-4">
        <StateLine tone="ok">That's right. Now choose how Codename: Kaiju opens.</StateLine>
        <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
          <legend className="mb-2 p-0 text-[13px] font-semibold">Sign-in</legend>
          <Choice name="after" value="login" checked={!off} onPick={() => setOff(false)} label="Set a new login" />
          <Choice name="after" value="off" checked={off} onPick={() => setOff(true)} label="Turn sign-in off" note="Anyone on your network can then open these settings." />
        </fieldset>
        {!off && (
          <div className="flex flex-col gap-4">
            <TextField label="New username" autoComplete="username" value={login.username} error={loginErrors.username} onChange={(e) => setLogin({ ...login, username: e.target.value })} />
            <PasswordField label="New password" autoComplete="new-password" hint={`At least ${MIN} characters`} value={login.password} error={loginErrors.password} onChange={(e) => setLogin({ ...login, password: e.target.value })} />
            <PasswordField label="New password again" autoComplete="new-password" value={login.again} error={loginErrors.again} onChange={(e) => setLogin({ ...login, again: e.target.value })} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button kind="primary" type="submit" disabled={busy}>
            {off ? 'Turn sign-in off' : 'Set login and sign in'}
          </Button>
          <span role="status" aria-live="polite" className="text-[14px]">
            {busy ? <StateLine tone="checking">Saving…</StateLine> : loginErrors.form && <StateLine tone="danger">{loginErrors.form}</StateLine>}
          </span>
        </div>
      </form>
    );
  }

  return (
    <form noValidate onSubmit={checkProof} className="flex flex-col gap-4">
      <p className="m-0">
        This resets the sign-in: you set a new username and password, or turn sign-in off. Your settings stay as they
        are. First, prove this copy of Codename: Kaiju is yours.
      </p>
      {kind !== 'code' && (
        <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
          <legend className="mb-2 p-0 text-[13px] font-semibold">Prove it with</legend>
          <Choice name="proof" value="recovery-key" checked={kind === 'recovery-key'} onPick={() => pick('recovery-key')} label="Your recovery key" note="Shown when the login was made" />
          {offersPassword && (
            <Choice name="proof" value="provider-password" checked={kind === 'provider-password'} onPick={() => pick('provider-password')} label="Your Usenet provider's password" note="The password of any provider Codename: Kaiju holds" />
          )}
        </fieldset>
      )}
      {kind === 'code' && (
        <p role="status" className="m-0">
          <StateLine tone="ok">
            Codename: Kaiju wrote a one-time code to reset-code.txt in its config folder, and to its log. It works once, for 15
            minutes.
          </StateLine>
        </p>
      )}
      {kind === 'provider-password' ? (
        <PasswordField ref={proofField} label={LABEL[kind]} autoComplete="off" value={proof} error={proofError} onChange={(e) => setProof(e.target.value)} />
      ) : (
        <TextField ref={proofField} label={LABEL[kind]} autoComplete="off" value={proof} error={proofError} onChange={(e) => setProof(e.target.value)} />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button kind="primary" type="submit" disabled={busy}>
          Check
        </Button>
        {kind === 'code' && (
          <Button kind="quiet" onClick={() => pick('recovery-key')}>
            Back to the recovery key
          </Button>
        )}
        {busy && <StateLine tone="checking">Checking…</StateLine>}
      </div>
      <div className="flex flex-col gap-1.5 border-t border-border pt-3">
        <Button kind="quiet" className="self-start" onClick={sendCode} disabled={busy}>
          {kind === 'code' ? 'Write a new code' : 'Lost both?'}
        </Button>
        <p className="m-0 text-[13px] text-text-muted">
          Codename: Kaiju writes a one-time code into its config folder. Only someone who can open that folder can use it.
        </p>
        {codeSent !== 'no' && codeSent !== 'sent' && (
          <p role="alert" className="m-0">
            <StateLine tone="danger">{codeSent}</StateLine>
          </p>
        )}
      </div>
    </form>
  );
}

/** The link under the sign-in form and the box it opens. */
export function ForgotLogin() {
  const [open, setOpen] = useState(false);
  // Signing in (or turning sign-in off) unmounts the sign-in form this box lives in: close it first.
  const finished = (after: () => void) => {
    setOpen(false);
    after();
  };
  return (
    <>
      <Button kind="quiet" className="self-start" onClick={() => setOpen(true)}>
        Forgot your login?
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Forgot your login?" description="Reset the sign-in. Your settings stay as they are.">
        {open && <ForgotBody onFinished={finished} />}
      </Dialog>
    </>
  );
}
