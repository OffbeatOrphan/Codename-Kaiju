// The Account page: change the login (username and password in one form, the current password
// confirms, the viewer stays signed in), the addresses these settings open at, the Version part, and the credits TMDB's and
// TheTVDB's terms require, shown here once and nowhere else. Signed out, the login part is the app's sign-in.
import { useEffect, useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import { Button, FormFooter, StateLine, TextField, type SaveResult } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { PasswordField } from '@/components/PasswordField';
import { MIN_PASSWORD as MIN, ShortPasswordNote } from '@/auth/PasswordReminder';
import { RecoveryKey } from '@/auth/RecoveryKey';
import { wrongTry } from '@/auth/Wait';
import { api } from '@/lib/api';
import { VersionBlock } from '@/version/VersionBlock';
import { WebAddresses } from './account/WebAddresses';
import tmdbLogo from '@/assets/tmdb-logo.svg';

const link = 'font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2';

type Reply = { token?: string; username?: string; recoveryKey?: string; shortPassword?: boolean; wait?: number; field?: string; error?: string; message?: string };
const said = (r: { status: number; body: Reply }) => r.body.error ?? r.body.message ?? `Not changed: Codename: Kaiju answered ${r.status}.`;

const loginSchema = z
  .object({
    username: z.string().trim().min(1, 'Choose a username.'),
    newPassword: z.string().refine((v) => v === '' || v.length >= MIN, `Use at least ${MIN} characters, or leave it empty to keep the password.`),
    again: z.string(),
    currentPassword: z.string().min(1, 'Enter your current password to confirm.'),
  })
  .refine((v) => v.again === v.newPassword, { path: ['again'], message: 'The two new passwords differ.' });
type LoginValues = z.infer<typeof loginSchema>;

/** Change the username and/or the password in one plain form; the current password confirms; the viewer stays signed in. */
function LoginForm({ username, onChanged }: { username: string; onChanged: (username: string) => void }) {
  const { signedIn } = useAuth();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const [key, setKey] = useState<string | null>(null);
  const [wrongPassword, setWrongPassword] = useState<ReactNode>(); // with its countdown, when wrong tries wait
  const { register, handleSubmit, reset, setError, formState: { errors } } = useForm<LoginValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { username, newPassword: '', again: '', currentPassword: '' },
  });

  const submit = handleSubmit(async (v) => {
    setResult({ phase: 'busy' });
    // A 401 (the sign-in ended meanwhile) signs the app out through api(), and this form gives way to the sign-in.
    const r = await api<Reply>('/api/account/login', {
      method: 'POST',
      body: { username: v.username, newPassword: v.newPassword, currentPassword: v.currentPassword },
    });
    if (r.status === 200 && r.body.token) {
      signedIn(r.body.token, r.body.shortPassword);
      onChanged(r.body.username ?? v.username);
      reset({ username: r.body.username ?? v.username, newPassword: '', again: '', currentPassword: '' });
      setResult({ phase: 'done', ok: true, text: 'Login changed. You stay signed in here; other browsers sign in again.' });
      if (r.body.recoveryKey) setKey(r.body.recoveryKey);
      return;
    }
    if (r.body.field === 'currentPassword' || r.body.field === 'username' || r.body.field === 'newPassword') {
      setError(r.body.field, { type: 'server', message: r.body.error });
      setWrongPassword(wrongTry(r, r.body.error ?? ''));
    }
    setResult({ phase: 'done', ok: false, text: r.body.field ? 'Not changed: see the field above.' : said(r) });
  });

  if (key) {
    return (
      <div className="flex flex-col">
        <p role="status" className="m-0 px-4 pt-4">
          <StateLine tone="ok">Login changed. You stay signed in here; other browsers sign in again. A new recovery key replaces the old one.</StateLine>
        </p>
        <RecoveryKey value={key} onDone={() => setKey(null)} />
      </div>
    );
  }

  return (
    <form noValidate onSubmit={submit} data-search-target="password" className="flex flex-col gap-4 p-4">
      <ShortPasswordNote />
      <div className="grid max-w-[420px] grid-cols-1 gap-4">
        <TextField label="Username" autoComplete="username" error={errors.username?.message} {...register('username')} />
        <PasswordField label="New password" autoComplete="new-password" hint="Leave it empty to keep your password" error={errors.newPassword?.message} {...register('newPassword')} />
        <PasswordField label="New password again" autoComplete="new-password" error={errors.again?.message} {...register('again')} />
        <PasswordField label="Current password" autoComplete="current-password" hint="Confirms the change" error={errors.currentPassword?.type === 'server' ? wrongPassword : errors.currentPassword?.message} {...register('currentPassword')} />
      </div>
      <FormFooter result={result} busyText="Saving…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Save login
        </Button>
      </FormFooter>
    </form>
  );
}

/** The signed-in login's name, for the section's summary and the form. */
function useUsername(signedIn: boolean) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!signedIn) return setName(null);
    void api<{ username?: string }>('/api/auth/status').then((r) => setName(r.body.username ?? null));
  }, [signedIn]);
  return [name, setName] as const;
}

function Login() {
  const { status } = useAuth();
  const [username, setUsername] = useUsername(status === 'authenticated');
  if (status === 'authenticated') {
    return (
      <Block title="Login" note={username ? `Signed in as ${username}` : 'Signed in'}>
        {username === null ? (
          <p role="status" className="m-0 p-4">
            <StateLine tone="checking">Loading your login…</StateLine>
          </p>
        ) : (
          <LoginForm username={username} onChanged={setUsername} />
        )}
      </Block>
    );
  }
  if (status === 'login_required') {
    return (
      <Block title="Login" note="Sign in to change it">
        <SignInForm />
      </Block>
    );
  }
  return (
    <Block title="Login">
      <p role="status" className="m-0 p-4">
        {status === 'loading' ? <StateLine tone="checking">Checking who is signed in…</StateLine>
          : status === 'setup_required' ? 'No login made yet: setup makes it first.'
          : "Codename: Kaiju didn't answer. Check it is running, then reload this page."}
      </p>
    </Block>
  );
}

/** The credits TMDB's API terms (§3, logo and notice) and TheTVDB's API page (a direct link to TheTVDB.com) require. */
function Credits() {
  return (
    <Block title="Credits" note="What TMDB and TheTVDB ask for">
      <div data-search-target="credits" className="flex flex-col gap-4 px-4 py-4">
        <div className="flex flex-col gap-3">
          <a href="https://www.themoviedb.org" className="self-start rounded-sm">
            <img src={tmdbLogo} alt="TMDB" width={108} height={14} className="block h-[14px] w-auto" />
          </a>
          <p className="m-0">Codename: Kaiju uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.</p>
        </div>
        <p className="m-0">
          Metadata provided by <a href="https://thetvdb.com" className={link}>TheTVDB.com</a>.
        </p>
      </div>
    </Block>
  );
}

export function AccountPage() {
  const { status } = useAuth();
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="Account" sub="Your login, where these settings open, the version Codename: Kaiju runs, and the credits it owes." />
      <MainAndRail main={<><Login />{status === 'authenticated' && <WebAddresses />}</>} rail={<><VersionBlock /><Credits /></>} />
    </div>
  );
}
