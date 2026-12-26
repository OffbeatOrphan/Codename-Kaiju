// Setup step 1, Create login: the login for Codename: Kaiju, with its recovery key shown once (auth/CreateLogin.tsx).
import { Link, useNavigate } from 'react-router';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import { StateLine } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { CreateLoginForm } from '@/auth/CreateLogin';
import { SignInForm } from '@/auth/SignIn';
import { SetupRail } from './SetupRail';
import { forgetDraft } from './biomeDraft';
import { useSetupState } from './useSetupState';

/** A login exists: say so, and go on (signed in) or sign in first. */
function AlreadyMade() {
  const { status } = useAuth();
  const { state } = useSetupState();
  return (
    <Block title="Your login" note="Already made">
      <div className="flex flex-col gap-3 px-4 pt-3">
        <StateLine tone="ok">Codename: Kaiju already has its login.</StateLine>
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
  const navigate = useNavigate();
  const { status } = useAuth();
  const { state } = useSetupState();
  return (
    <div className="flex flex-col gap-6">
      <PageHead
        title="Create login"
        sub="Setup, step 1 of 4. This is the login for Codename: Kaiju. You sign in with it to open these settings from any browser; your player doesn't need it."
      />
      <MainAndRail
        main={
          <>
            {/* The intro is the page's sub line, so the main and rail heads stay level. */}
            {status === 'loading' ? null : status === 'setup_required' ? (
              <Block title="Your login" note="Only you will use it">
                <CreateLoginForm doneText="I kept it, go on" onMade={() => { forgetDraft(); navigate('/setup/connect'); }} />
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
