// Who is looking: Codename: Kaiju's own word on it (/api/auth/status): no login made yet (a fresh install), a login
// that isn't signed in, or signed in. Setup and every page that reads settings ask here first. `users_unreadable`: config/users.json is there but can't be read, so nothing opens and nothing is written. `login_needed`: an older
// Version ran this copy with no sign-in, and no page opens before its login is made (CreateLogin.tsx). Asking renews the
// sign-in: it lasts 30 days from when the settings were last opened.
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, getToken, onSignedOut, setToken } from '@/lib/api';

export type AuthStatus = 'loading' | 'setup_required' | 'login_needed' | 'users_unreadable' | 'login_required' | 'authenticated' | 'unreachable';

interface Auth {
  status: AuthStatus;
  /** A login was made or signed in: keep its token. */
  signedIn: (token: string, shortPassword?: boolean) => void;
  /** The password is shorter than a new one may be (PasswordReminder.tsx). */
  shortPassword: boolean;
  /** The viewer just signed in with a short password, and has not put the reminder away. */
  remind: boolean;
  forgetReminder: () => void;
}

const Ctx = createContext<Auth>({ status: 'loading', signedIn: () => {}, shortPassword: false, remind: false, forgetReminder: () => {} });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [shortPassword, setShortPassword] = useState(false);
  const [remind, setRemind] = useState(false);
  const ask = useCallback(async () => {
    const sent = getToken();
    const r = await api<{ status?: AuthStatus; token?: string; shortPassword?: boolean }>('/api/auth/status');
    // Only in place of the one asked with: a login made or changed meanwhile has its own.
    if (r.body?.token && getToken() === sent) setToken(r.body.token);
    setShortPassword(r.body?.shortPassword === true);
    const s = r.body?.status;
    setStatus(s === 'setup_required' || s === 'login_needed' || s === 'users_unreadable' || s === 'login_required' || s === 'authenticated' ? s : 'unreachable');
  }, []);
  useEffect(() => {
    void ask();
    return onSignedOut(() => {
      setRemind(false);
      void ask();
    });
  }, [ask]);
  const signedIn = useCallback((token: string, short = false) => {
    setToken(token);
    setShortPassword(short);
    setRemind(short);
    setStatus('authenticated');
  }, []);
  const forgetReminder = useCallback(() => setRemind(false), []);
  return <Ctx.Provider value={{ status, signedIn, shortPassword, remind, forgetReminder }}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);
