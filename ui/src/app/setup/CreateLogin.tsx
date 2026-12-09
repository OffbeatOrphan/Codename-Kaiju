// Setup step 1, Create login: the login for Codename: Kaiju, made with Codename: Kaiju's own account creation, and
// shown its recovery key once; or "No sign-in" beside it: anyone on the network then opens the
// settings, and Account can turn a sign-in on later.
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import { Button, FormFooter, StateLine, TextField, type SaveResult } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { PasswordField } from '@/components/PasswordField';
import { RecoveryKey } from '@/auth/RecoveryKey';
import { api } from '@/lib/api';
import { SetupRail } from './SetupRail';
import { useSetupState } from './useSetupState';

const schema = z
  .object({
    username: z.string().trim().min(1, 'Choose a username.'),
    password: z.string().min(4, 'Use at least 4 characters.'),
    again: z.string(),
  })
  .refine((v) => v.password === v.again, {
    path: ['again'],
    message: "The two passwords don't match.",
  });
type Values = z.infer<typeof schema>;

function CreateLoginForm() {
  const { signedIn, signInTurnedOff } = useAuth();
  const navigate = useNavigate();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const [made, setMade] = useState<{ token: string; key: string } | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { username: '', password: '', again: '' },
  });
  const submit = handleSubmit(async (v) => {
    setResult({ phase: 'busy' });
    const r = await api<{ token?: string; recoveryKey?: string; error?: string; message?: string }>('/api/auth/setup', {
      method: 'POST',
      body: { username: v.username, password: v.password },
    });
    if (r.status === 200 && r.body.token) {
      // The page goes on once the key is kept: signing in first would swap this form for "already has its login".
      if (r.body.recoveryKey) return setMade({ token: r.body.token, key: r.body.recoveryKey });
      signedIn(r.body.token);
      navigate('/setup/connect');
      return;
    }
    setResult({
      phase: 'done',
      ok: false,
      text: r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`,
    });
  });
  const noSignIn = async () => {
    setResult({ phase: 'busy' });
    const r = await api<{ signIn?: boolean; error?: string; message?: string }>('/api/auth/setup', { method: 'POST', body: { noSignIn: true } });
    if (r.status === 200 && r.body.signIn === false) {
      signInTurnedOff();
      navigate('/setup/connect');
      return;
    }
    setResult({ phase: 'done', ok: false, text: r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.` });
  };
  if (made) {
    return (
      <RecoveryKey
        value={made.key}
        doneText="I kept it, go on"
        onDone={() => {
          signedIn(made.token);
          navigate('/setup/connect');
        }}
      />
    );
  }
  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4 p-4">
      <TextField label="Username" autoComplete="username" wrapClass="sm:max-w-[360px]" error={errors.username?.message} {...register('username')} />
      <div className="grid gap-4 sm:grid-cols-2">
        <PasswordField label="Password" autoComplete="new-password" hint="At least 4 characters" error={errors.password?.message} {...register('password')} />
        <PasswordField label="Password again" autoComplete="new-password" error={errors.again?.message} {...register('again')} />
      </div>
      <p className="m-0 text-[13px] text-text-muted">
        Or choose No sign-in: anyone on your network can then open these settings. Account can add a login later.
      </p>
      <FormFooter result={result} busyText="Saving…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Create login
        </Button>
        <Button onClick={noSignIn} disabled={result.phase === 'busy'}>
          No sign-in
        </Button>
      </FormFooter>
    </form>
  );
}

/** A login exists: say so, and go on (signed in) or sign in first. */
function AlreadyMade() {
  const { status, signIn } = useAuth();
  const { state } = useSetupState();
  return (
    <Block title="Your login" note="Already made">
      <div className="flex flex-col gap-3 px-4 pt-3">
        <StateLine tone="ok">{signIn ? 'Codename: Kaiju already has its login.' : 'Codename: Kaiju is set up with no sign-in.'}</StateLine>
        {status === 'authenticated' && (
          <Link
            to={state?.next ?? '/setup/connect'}
            className="mb-3 self-start font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2"
          >
            Go on with setup
          </Link>
        )}
        {status === 'login_required' && <p className="m-0 text-text-muted">Sign in with it to go on.</p>}
      </div>
      {status === 'login_required' && <SignInForm />}
    </Block>
  );
}

export function CreateLoginStep() {
  const { status } = useAuth();
  const { state } = useSetupState();
  return (
    <div className="flex flex-col gap-6">
      <PageHead
        title="Create login"
        sub="Setup, step 1 of 3. This is the login for Codename: Kaiju. You sign in with it to open these settings from any browser; your player doesn't need it."
      />
      <MainAndRail
        main={
          <>
            {/* The intro is the page's sub line, so the main and rail heads stay level. */}
            {status === 'loading' ? null : status === 'setup_required' ? (
              <Block title="Your login" note="Only you will use it">
                <CreateLoginForm />
              </Block>
            ) : status === 'unreachable' ? (
              <StateLine tone="danger">Codename: Kaiju didn't answer. Check it is running, then reload this page.</StateLine>
            ) : (
              <AlreadyMade />
            )}
          </>
        }
        rail={<SetupRail current={1} state={state} />}
      />
    </div>
  );
}
