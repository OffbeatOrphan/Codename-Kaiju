// Connect's part 3: the first indexer. With none saved it opens on the preset list; once one is added it says
// which are added, the last result in words, and offers to add another (which can be cancelled). When the add form
// closes, focus goes to "Add another indexer", so the keyboard never drops back to the top of the page.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, StateLine } from '@/components/form';
import { AddIndexer } from '@/indexers/AddIndexer';
import { loadIndexerNames } from '@/indexers/indexers';

export function FirstIndexer({ onResult }: { onResult: (passed: boolean) => void }) {
  const [names, setNames] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [last, setLast] = useState('');
  const [refocus, setRefocus] = useState(false);
  const another = useRef<HTMLButtonElement>(null);

  const reload = useCallback(async () => {
    const r = await loadIndexerNames();
    if ('error' in r) return setError(r.error);
    setError(null);
    setNames(r);
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (refocus && another.current) {
      another.current.focus();
      setRefocus(false);
    }
  });
  const close = () => {
    setAdding(false);
    setRefocus(true);
  };

  if (error) return <StateLine tone="danger">{error}</StateLine>;
  if (!names) {
    return (
      <div role="status" className="py-1">
        <StateLine tone="checking">Loading what you saved…</StateLine>
      </div>
    );
  }
  if (names.length === 0 || adding) {
    return (
      <div className="flex flex-col gap-3">
        <AddIndexer
          autoFocus={adding}
          onAdded={(message) => {
            setLast(message);
            close();
            void reload().then(() => setRefocus(true));
            onResult(true);
          }}
          onFailed={() => onResult(false)}
        />
        {names.length > 0 && (
          <Button kind="quiet" className="self-start" onClick={close}>
            Cancel
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 break-words">
        <span className="font-semibold">Added:</span> {names.join(', ')}
      </p>
      <div role="status" aria-live="polite" className="min-h-6 empty:hidden">
        {last && <StateLine tone="ok">{last}</StateLine>}
      </div>
      <Button ref={another} kind="quiet" className="self-start" onClick={() => setAdding(true)}>
        Add another indexer
      </Button>
    </div>
  );
}
