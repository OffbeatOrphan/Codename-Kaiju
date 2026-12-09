// Who is looking: Codename: Kaiju's own word on it (/api/auth/status): no login made yet (a fresh install), a login
// that isn't signed in, or signed in. Setup and every page that reads settings ask here first. With sign-in off
// (setup's "No sign-in", or Account), everyone counts as signed in and `signIn` is false.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, onSignedOut, setToken } from '@/lib/api';

export type AuthStatus = 'loading' | 'setup_required' | 'login_required' | 'authenticated' | 'unreachable';

interface Auth {
  status: AuthStatus;
  /** Whether opening the settings needs a sign-in (false after "No sign-in"). */
  signIn: boolean;
  /** A login was made or signed in: keep its token. */
  signedIn: (token: string) => void;
  /** Sign-in was turned off (or setup chose none): no token is needed. */
  signInTurnedOff: () => void;
}

const Ctx = createContext<Auth>({ status: 'loading', signIn: true, signedIn: () => {}, signInTurnedOff: () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [signIn, setSignIn] = useState(true);
  const ask = useCallback(async () => {
    const r = await api<{ status?: AuthStatus; signIn?: boolean }>('/api/auth/status');
    const s = r.body?.status;
    setSignIn(r.body?.signIn !== false);
    setStatus(s === 'setup_required' || s === 'login_required' || s === 'authenticated' ? s : 'unreachable');
  }, []);
  useEffect(() => {
    void ask();
    return onSignedOut(() => void ask());
  }, [ask]);
  const signedIn = useCallback((token: string) => {
    setToken(token);
    setSignIn(true);
    setStatus('authenticated');
  }, []);
  const signInTurnedOff = useCallback(() => {
    setToken(null);
    setSignIn(false);
    setStatus('authenticated');
  }, []);
  return <Ctx.Provider value={{ status, signIn, signedIn, signInTurnedOff }}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);
