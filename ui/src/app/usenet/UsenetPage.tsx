// The Usenet page: the viewer's Usenet provider, changed and tested with one Save and test and written to
// Codename: Kaiju and the built-in AltMount together, with "Verify TLS certificates" under Advanced. The rail says AltMount's
// state in one line ("Connected, built in"): Codename: Kaiju runs it and sets it up, so there is nothing to manage there.
import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { Block, MainAndRail, PageHead, box } from '@/components/layout';
import { Button, StateLine } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { cn } from '@/lib/utils';
import { ProviderForm, SEARCH_TARGET } from './ProviderForm';
import { loadAltmount, type AltmountState } from './provider';

function AltmountLine() {
  const [s, setS] = useState<AltmountState | null>(null);
  const check = useCallback(() => {
    setS(null);
    void loadAltmount().then(setS);
  }, []);
  useEffect(check, [check]);
  return (
    <Block title="AltMount" note="Streams each Source">
      <div className="flex flex-col gap-1.5 px-4 py-3" role="status" aria-live="polite">
        {!s ? (
          <StateLine tone="checking">Checking AltMount…</StateLine>
        ) : (
          <>
            <StateLine tone={s.ok ? 'ok' : 'danger'}>{s.state}</StateLine>
            <p className="m-0 text-[13px] text-text-muted">
              {!s.ok
                ? (s.detail ?? 'Codename: Kaiju could not reach it.')
                : s.builtIn
                  ? 'Codename: Kaiju sets it up and gives it your provider; there is nothing to manage.'
                  : 'Your own AltMount, at the address Codename: Kaiju was given.'}
            </p>
            {!s.ok && (
              <Button kind="quiet" className="self-start" onClick={check}>
                Check again
              </Button>
            )}
          </>
        )}
      </div>
    </Block>
  );
}

/** Counts the search box's landings on "Verify TLS certificates". The search box forgets a landing at once, before the
 * form has loaded, so the page (shown from the first render) notices it and the form opens Advanced when it shows. */
function useTlsLandings(): number {
  const location = useLocation();
  const [n, setN] = useState(0);
  useEffect(() => {
    if ((location.state as { searchTarget?: string } | null)?.searchTarget === SEARCH_TARGET.verifyTls) setN((x) => x + 1);
  }, [location.key, location.state]);
  return n;
}

export function UsenetPage() {
  const { status } = useAuth();
  const tlsLandings = useTlsLandings();
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="Usenet" sub="Your Usenet provider, and AltMount, which streams from it." />
      {status === 'setup_required' ? (
        <p className="m-0">
          Codename: Kaiju has no login yet.{' '}
          <Link to="/setup/login" className="font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2">
            Start setup
          </Link>{' '}
          to create it; you enter your Usenet provider in its second step.
        </p>
      ) : status === 'login_required' ? (
        <MainAndRail
          main={
            <section aria-label="Sign in" className={cn(box, 'overflow-hidden')}>
              <p className="m-0 px-4 pt-4">Sign in with Codename: Kaiju's login to see your Usenet provider.</p>
              <SignInForm />
            </section>
          }
        />
      ) : status === 'unreachable' ? (
        <StateLine tone="danger">Codename: Kaiju didn't answer. Check it is running, then reload this page.</StateLine>
      ) : status === 'loading' ? null : (
        <MainAndRail
          main={
            <Block title="Usenet provider" note="Tested when you save; AltMount gets it too">
              <div className="flex flex-col p-4" data-search-target={SEARCH_TARGET.provider}>
                <ProviderForm advanced openAdvanced={tlsLandings} />
              </div>
            </Block>
          }
          rail={<AltmountLine />}
        />
      )}
    </div>
  );
}
