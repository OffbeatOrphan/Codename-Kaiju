// How many indexers are failing, for the sidebar's count beside Indexers. One shared count:
// the shell reads it, and the Indexers page sets it from each table it loads, so the two never disagree. It is read
// from the server only while signed in, and never asks the indexers more than the page's own checks do.
import { useEffect, useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/auth/auth';

let count = 0;
const listeners = new Set<() => void>();

export function setFailingIndexers(n: number) {
  if (n === count) return;
  count = n;
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The failing count; loaded when the viewer is signed in, 0 otherwise. */
export function useFailingIndexers(): number {
  const { status } = useAuth();
  useEffect(() => {
    if (status !== 'authenticated') return setFailingIndexers(0);
    void api<{ count?: number }>('/api/indexers/failing').then((r) => {
      if (r.status === 200 && typeof r.body.count === 'number') setFailingIndexers(r.body.count);
    });
  }, [status]);
  return useSyncExternalStore(subscribe, () => count);
}
