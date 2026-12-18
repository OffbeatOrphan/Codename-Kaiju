// The Usenet provider form, used by setup's Connect step and the Usenet page: server, port, TLS,
// username, password and connections, then one Save and test. Codename: Kaiju logs in to the provider and says what happened
// in words beside the button; only a login that works is saved (for the Play-time check, and in the built-in AltMount).
// What was typed stays in the form when the test fails, so only the wrong part needs fixing.
// The Usenet page also shows Advanced: "Verify TLS certificates", with its warning when off, tested and saved
// by the same Save and test.
import { useEffect, useState } from 'react';
import { Collapsible } from '@base-ui/react/collapsible';
import { ChevronRight } from 'lucide-react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Button, FormFooter, StateLine, TextField, Toggle, type SaveResult } from '@/components/form';
import { loadProvider, saveProvider, type ProviderView } from './provider';

const whole = (min: number, max: number, say: string) =>
  z
    .string()
    .trim()
    .refine((v) => /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max, say);

const schema = z.object({
  host: z.string().trim().min(1, "Enter the server address from your provider's welcome email."),
  port: whole(1, 65535, 'A number from 1 to 65535: usually 563 with TLS, 119 without.'),
  useTLS: z.boolean(),
  username: z.string().trim(),
  password: z.string(),
  connections: whole(1, 1000, 'A whole number from 1 to 1000: how many your plan allows.'),
  verifyTlsCertificates: z.boolean(),
});
type Values = z.infer<typeof schema>;

const BLANK: Values = {
  host: '',
  port: '563',
  useTLS: true,
  username: '',
  password: '',
  connections: '20',
  verifyTlsCertificates: true,
};

/** The search box's targets on this form (usenet.search.ts). */
export const SEARCH_TARGET = { provider: 'usenet-provider', verifyTls: 'usenet-verify-tls' } as const;

/**
 * Advanced: the TLS certificate check, closed until opened, or until `openRequests` grows (the search box lands). With
 * TLS off there is no certificate to check: it says so, and keeps the setting for when TLS is on.
 */
function Advanced({
  verify,
  onVerify,
  tls,
  openRequests,
}: {
  verify: boolean;
  onVerify: (on: boolean) => void;
  tls: boolean;
  openRequests: number;
}) {
  const [open, setOpen] = useState(openRequests > 0);
  useEffect(() => {
    if (openRequests > 0) setOpen(true);
  }, [openRequests]);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="-mx-4 border-t border-border">
      <Collapsible.Trigger className="group flex min-h-10 w-full cursor-pointer items-center justify-between gap-4 px-4 py-2 text-left hover:bg-raised focus-visible:-outline-offset-2">
        <span className="flex min-w-0 flex-col">
          <span className="text-[13px] font-semibold">Advanced</span>
          <span className="text-[13px] text-text-muted">
            Verify TLS certificates: {tls ? (verify ? 'On' : 'Off') : 'only with TLS'}
          </span>
        </span>
        <ChevronRight aria-hidden size={18} className="shrink-0 transition-transform duration-200 ease-out group-data-[panel-open]:rotate-90" />
      </Collapsible.Trigger>
      <Collapsible.Panel className="flex flex-col gap-3 border-t border-border px-4 pt-3 pb-0">
        <div data-search-target={SEARCH_TARGET.verifyTls}>
          <Toggle
            label="Verify TLS certificates"
            note={
              !tls
                ? 'Applies only when Encrypted connection (TLS) is on'
                : verify
                  ? 'Checks that the server really is your provider'
                  : "Off: the server's certificate won't be checked"
            }
            checked={verify}
            onChange={onVerify}
          />
        </div>
        {tls && !verify && (
          <p className="m-0 text-[13px]">
            <StateLine tone="warn">
              Anyone between Codename: Kaiju and your provider could pose as it and read your login. Turn this off only for a
              server you trust whose certificate fails the check, and only until it is fixed.
            </StateLine>
          </p>
        )}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

/**
 * `onResult` hears each Save and test's outcome (true: saved). `advanced` shows "Verify TLS certificates" under
 * Advanced (the Usenet page); without it the saved setting is used and kept. Advanced opens whenever
 * `openAdvanced` grows.
 */
export function ProviderForm({
  onResult,
  advanced = false,
  openAdvanced = 0,
}: {
  onResult?: (passed: boolean) => void;
  advanced?: boolean;
  openAdvanced?: number;
}) {
  const [saved, setSaved] = useState<ProviderView | null>(null);
  const [loading, setLoading] = useState<string | null>('Loading what you saved…');
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const {
    register,
    control,
    handleSubmit,
    reset,
    setError,
    watch,
    formState: { errors },
  } = useForm<Values>({ resolver: zodResolver(schema), defaultValues: BLANK });

  useEffect(() => {
    let live = true;
    void loadProvider().then((r) => {
      if (!live) return;
      if ('error' in r) return setLoading(r.error);
      setLoading(null);
      setSaved(r.provider);
      // A saved provider passed its test when it was saved: the footer says so until the next Save and test.
      if (r.provider) setResult({ phase: 'done', ok: true, text: 'Saved after a passing test' });
      if (r.provider) {
        const p = r.provider;
        reset({
          host: p.host,
          port: String(p.port),
          useTLS: p.useTLS,
          username: p.username,
          password: '',
          connections: String(p.connections ?? 20),
          verifyTlsCertificates: p.verifyTlsCertificates,
        });
      }
    });
    return () => {
      live = false;
    };
  }, [reset]);

  const submit = handleSubmit(async (v) => {
    if (v.username && !v.password && !(saved?.hasPassword && saved.host === v.host && saved.port === Number(v.port) && saved.username === v.username)) {
      setError('password', { message: 'Enter the password for this account.' });
      return;
    }
    setResult({ phase: 'busy' });
    const r = await saveProvider({
      host: v.host,
      port: Number(v.port),
      useTLS: v.useTLS,
      username: v.username,
      password: v.password,
      connections: Number(v.connections),
      ...(advanced ? { verifyTlsCertificates: v.verifyTlsCertificates } : {}),
    });
    setResult({ phase: 'done', ok: r.ok, text: r.message, warning: r.warning });
    if (r.ok && r.provider) setSaved(r.provider);
    onResult?.(r.ok);
  });

  if (loading) {
    return (
      <div role="status" className="py-1">
        <StateLine tone={loading.startsWith('Loading') ? 'checking' : 'danger'}>{loading}</StateLine>
      </div>
    );
  }

  // The saved password stays with the server, port and username it was saved for.
  const [host, port, username] = watch(['host', 'port', 'username']);
  const keepsPassword = saved?.hasPassword && saved.host === host.trim() && saved.port === Number(port) && saved.username === username.trim();
  const useTLS = watch('useTLS');
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_120px]">
        <TextField label="Server address" placeholder="news.yourprovider.com" autoComplete="off" error={errors.host?.message} {...register('host')} />
        <TextField label="Port" inputMode="numeric" className="tabular-nums" error={errors.port?.message} {...register('port')} />
      </div>
      <Controller
        control={control}
        name="useTLS"
        render={({ field }) => (
          <Toggle
            label="Encrypted connection (TLS)"
            note={field.value ? 'Keep on; 563 is the usual TLS port' : 'Off: your login goes over the network unencrypted'}
            checked={field.value}
            onChange={field.onChange}
          />
        )}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Username" autoComplete="off" error={errors.username?.message} {...register('username')} />
        <TextField
          label="Password"
          type="password"
          autoComplete="new-password"
          placeholder={keepsPassword ? 'Saved; type to change it' : undefined}
          error={errors.password?.message}
          {...register('password')}
        />
      </div>
      <TextField
        label="Connections"
        inputMode="numeric"
        className="tabular-nums"
        wrapClass="max-w-[360px]"
        hint="How many your plan allows"
        error={errors.connections?.message}
        {...register('connections')}
      />
      {advanced && (
        <Controller
          control={control}
          name="verifyTlsCertificates"
          render={({ field }) => (
            <Advanced verify={field.value} onVerify={field.onChange} tls={useTLS} openRequests={openAdvanced} />
          )}
        />
      )}
      <FormFooter result={result} busyText="Logging in to your provider…">
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Save and test
        </Button>
      </FormFooter>
    </form>
  );
}
