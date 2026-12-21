// The login for Codename: Kaiju, made with a username and password and shown its recovery key once. It is made on setup's
// first step, and on the page below by whoever updated a copy that an older Version ran with no sign-in: every settings
// page gives way to it until the login is there.
import { useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import { Button, FormFooter, TextField, type SaveResult } from '@/components/form';
import { PasswordField } from '@/components/PasswordField';
import { api } from '@/lib/api';
import { useAuth } from './auth';
import { MIN_PASSWORD } from './PasswordReminder';
import { RecoveryKey } from './RecoveryKey';

const schema = z
  .object({
    username: z.string().trim().min(1, 'Choose a username.'),
    password: z.string().min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters.`),
    again: z.string(),
  })
  .refine((v) => v.password === v.again, {
    path: ['again'],
    message: "The two passwords don't match.",
  });
type Values = z.infer<typeof schema>;

/** `intro` stands above the fields, gone once the login is made; `onMade` comes once the recovery key is kept and the viewer is signed in. */
export function CreateLoginForm({ intro, doneText, onMade }: { intro?: string; doneText: string; onMade?: () => void }) {
  const { signedIn } = useAuth();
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
      // The page goes on once the key is kept: signing in first would take this form, and the key, away.
      return setMade({ token: r.body.token, key: r.body.recoveryKey ?? '' });
    }
    setResult({
      phase: 'done',
      ok: false,
      text: r.body.error ?? r.body.message ?? `Codename: Kaiju answered ${r.status}.`,
    });
  });
  if (made) {
    return (
      <RecoveryKey
        value={made.key}
        doneText={doneText}
        onDone={() => {
          signedIn(made.token);
          onMade?.();
        }}
      />
    );
  }
  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4 p-4">
      {intro && <p className="m-0">{intro}</p>}
      <TextField label="Username" autoComplete="username" wrapClass="sm:max-w-[360px]" error={errors.username?.message} {...register('username')} />
      <div className="grid gap-4 sm:grid-cols-2">
        <PasswordField label="Password" autoComplete="new-password" hint={`At least ${MIN_PASSWORD} characters`} error={errors.password?.message} {...register('password')} />
        <PasswordField label="Password again" autoComplete="new-password" error={errors.again?.message} {...register('again')} />
      </div>
      <FormFooter result={result} busyText="Saving…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Create login
        </Button>
      </FormFooter>
    </form>
  );
}

/** The settings app, or the page that asks for the login it still needs. */
export function LoginNeeded({ children }: { children: ReactNode }) {
  const { status, why } = useAuth();
  if (status === 'users_unreadable') return <FileUnreadable what="login" why={why} />;
  if (status === 'config_unreadable') return <FileUnreadable what="settings" why={why} />;
  if (status !== 'login_needed') return children;
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="Create a login" sub="Codename: Kaiju's settings now always need a login." />
      <MainAndRail
        main={
          <Block title="Your login" note="Only you will use it">
            <CreateLoginForm
              intro="This copy has none yet. Choose a username and a password to open your settings again. Everything in them stays as it is, your Biomes and install links too. Your players keep playing: they never need the login."
              doneText="I kept it, open my settings"
            />
          </Block>
        }
      />
    </div>
  );
}

/** One of Codename: Kaiju's own files is there but can't be read: it leaves it as it is and opens nothing until it is mended.
 *  `why`: the server's words, which name the file and the copy it kept (src/config/schema.ts, src/auth/auth.ts). */
function FileUnreadable({ what, why }: { what: 'login' | 'settings'; why: string }) {
  return (
    <div className="flex flex-col gap-6">
      <PageHead title={`Your ${what} file can't be read`} sub="Codename: Kaiju's settings stay closed until it can." />
      <MainAndRail
        main={
          <Block title="What happened" note="Nothing was changed">
            <div className="flex flex-col gap-3 p-4">
              <p className="m-0 break-words">{why}</p>
              <p className="m-0">Reload this page once it runs again. Your players can't open their install links until then.</p>
            </div>
          </Block>
        }
      />
    </div>
  );
}
