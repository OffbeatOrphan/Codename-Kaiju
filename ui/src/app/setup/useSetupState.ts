// Setup's state as the server keeps it: which parts passed (the Biome too), whether Install is unlocked, and where setup goes on.
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/auth/auth';

export type SetupPart = 'login' | 'provider' | 'tmdb' | 'indexer' | 'tvdb' | 'biome';

export interface SetupState {
  passed: Record<SetupPart, boolean>;
  needed: SetupPart[];
  installUnlocked: boolean;
  finished: boolean;
  next: string;
  /** The install found this computer sleeps by itself when plugged in (the Installer's helper's file). */
  desktopSleepsWhenPluggedIn?: boolean;
}

/** The state once signed in (null before it answers), its error in words, and a refresh after a save. */
export function useSetupState(): {
  state: SetupState | null;
  error: string | null;
  refresh: () => void;
} {
  const { status } = useAuth();
  const [state, setState] = useState<SetupState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    void api<SetupState & { message?: string }>('/api/setup/state').then((r) => {
      if (r.status === 200) {
        setState(r.body);
        setError(null);
      } else if (r.status !== 401) setError(r.body?.message ?? `Codename: Kaiju answered ${r.status}.`);
    });
  }, []);
  useEffect(() => {
    if (status === 'authenticated') refresh();
  }, [status, refresh]);
  return { state, error, refresh };
}
