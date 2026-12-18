// Signing in to Codename: Kaiju: shown where a page needs the login and the browser isn't signed in, and at `/`.
// "Forgot your login?" beside Sign in resets a lost login (Forgot.tsx).
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import { Button, FormFooter, TextField, type SaveResult } from '@/components/form';
import { api } from '@/lib/api';
import { useAuth } from './auth';
import { ForgotLogin } from './Forgot';
import { wrongTry } from './Wait';

const schema = z.object({
  username: z.string().trim().min(1, 'Enter your username.'),
  password: z.string().min(1, 'Enter your password.'),
});
type Values = z.infer<typeof schema>;

export function SignInForm() {
  const { signedIn } = useAuth();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { username: '', password: '' },
  });
  const submit = handleSubmit(async (v) => {
    setResult({ phase: 'busy' });
    const r = await api<{ token?: string; shortPassword?: boolean; wait?: number; error?: string; message?: string }>('/api/auth/login', { method: 'POST', body: v });
    if (r.status === 200 && r.body.token) return signedIn(r.body.token, r.body.shortPassword);
    setResult({
      phase: 'done',
      ok: false,
      text:
        r.status === 401 || r.status === 429
          ? wrongTry(r, r.body.wait ? 'Wrong username or password. Check both.' : 'Wrong username or password. Check both and try again.')
          : (r.body.message ?? r.body.error ?? `Codename: Kaiju answered ${r.status}.`),
    });
  });
  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4 p-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Username" autoComplete="username" error={errors.username?.message} {...register('username')} />
        <TextField label="Password" type="password" autoComplete="current-password" error={errors.password?.message} {...register('password')} />
      </div>
      <FormFooter result={result} busyText="Signing in…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Sign in
        </Button>
        <ForgotLogin />
      </FormFooter>
    </form>
  );
}

/** A whole page asking to sign in. */
export function SignInPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="Sign in" sub="Sign in to Codename: Kaiju's settings." />
      <MainAndRail
        main={
          <Block title="Your login" note="The one made when Codename: Kaiju was set up">
            <SignInForm />
          </Block>
        }
      />
    </div>
  );
}
