// Asks before a page with something unsaved is left: by a link, the search, Back, or by closing the window.
import { useEffect, useRef, type ReactNode } from 'react';
import { useBlocker } from 'react-router';
import { Dialog } from '@/components/Dialog';
import { Button } from '@/components/form';

/**
 * `unsaved`: there is something to lose. `why`: what, in a sentence. `lostOnReload`: a reload or a closed window loses
 * it too, so the browser asks as well. Returns the question to put on the page, and `leaveFreely`, to call before the
 * page itself goes on (saved, or cancelled).
 */
export function useLeaveQuestion({ unsaved, why, lostOnReload = false }: { unsaved: boolean; why: string; lostOnReload?: boolean }): { question: ReactNode; leaveFreely: () => void } {
  const free = useRef(false);
  const stay = useRef<HTMLButtonElement>(null);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => unsaved && !free.current && currentLocation.pathname !== nextLocation.pathname);
  const guarded = unsaved && lostOnReload;
  useEffect(() => {
    if (!guarded) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [guarded]);
  return {
    leaveFreely: () => { free.current = true; },
    question: (
      <Dialog open={blocker.state === 'blocked'} onClose={() => blocker.reset?.()} title="Leave without saving?" initialFocus={stay}>
        <p className="m-0">{why}</p>
        <div className="mt-5 flex flex-wrap justify-end gap-3">
          <Button onClick={() => blocker.proceed?.()}>Leave without saving</Button>
          <Button ref={stay} kind="primary" onClick={() => blocker.reset?.()}>Stay here</Button>
        </div>
      </Dialog>
    ),
  };
}
