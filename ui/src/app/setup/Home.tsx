// `/`: a fresh install opens on Create login; a signed-in viewer goes where setup left off, or to Status once
// setup is done; anyone else signs in first.
import { Navigate } from 'react-router';
import { StateLine } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { SignInPage } from '@/auth/SignIn';
import { useSetupState } from './useSetupState';

export function Home() {
  const { status } = useAuth();
  const { state, error } = useSetupState();
  if (status === 'setup_required') return <Navigate to="/setup/login" replace />;
  if (status === 'login_required') return <SignInPage />;
  if (status === 'unreachable' || error)
    return <StateLine tone="danger">{error ?? "Codename: Kaiju didn't answer. Check it is running, then reload this page."}</StateLine>;
  if (status === 'authenticated' && state) return <Navigate to={state.next} replace />;
  return (
    <p role="status" className="m-0 text-text-muted">
      Opening Codename: Kaiju…
    </p>
  );
}
