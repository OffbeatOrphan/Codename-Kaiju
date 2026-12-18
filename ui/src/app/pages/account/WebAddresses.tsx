// Account's Web addresses: the viewer's own addresses these settings also open at, such as one behind a reverse proxy.
// The computer's own address and name need no approval. Removing one leaves a row with Undo in its place. An address
// not approved yet shows Codename: Kaiju's page that leads here (src/setup/settingsAddress.ts).
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Block, row } from '@/components/layout';
import { Button, FormFooter, StateLine, TextField, type SaveResult } from '@/components/form';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';

type Reply = { approved?: string[]; message?: string; error?: string };

export function WebAddresses() {
  /** Every address shown, the removed ones too (each with its Undo), in order. */
  const [list, setList] = useState<{ address: string; removed: boolean }[] | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<{ address: string; text: string } | null>(null);
  const items = useRef<HTMLUListElement>(null);

  useEffect(() => {
    void api<Reply>('/api/addresses').then((r) => {
      if (r.status === 200) setList((r.body.approved ?? []).map((a) => ({ address: a, removed: false })));
      else if (r.status !== 401) setLoadError(r.body.message ?? `Codename: Kaiju answered ${r.status}. Reload this page.`);
    });
  }, []);

  /** The list as Codename: Kaiju now has it, with the rows removed here kept for their Undo. */
  const show = (approved: string[]) =>
    setList((old) => {
      const kept = (old ?? []).map((i) => ({ ...i, removed: !approved.includes(i.address) }));
      return [...kept, ...approved.filter((a) => !kept.some((i) => i.address === a)).map((a) => ({ address: a, removed: false }))];
    });
  const why = (r: { status: number; body: Reply }) => r.body.message ?? r.body.error ?? `Not changed: Codename: Kaiju answered ${r.status}.`;

  const approve = async (e: FormEvent) => {
    e.preventDefault();
    if (!address.trim()) {
      setResult({ phase: 'idle' });
      return setError('Type the address, such as https://kaiju.example.org.');
    }
    setError(undefined);
    setResult({ phase: 'busy' });
    const r = await api<Reply>('/api/addresses', { method: 'POST', body: { address } });
    if (r.status !== 200) return setResult({ phase: 'done', ok: false, text: why(r) });
    show(r.body.approved ?? []);
    setAddress('');
    setResult({ phase: 'done', ok: true, text: r.body.message ?? 'Approved.' });
  };

  /** Remove one, or its Undo. Focus stays on the row: its other button takes the place of the one pressed. */
  const change = async (item: string, remove: boolean) => {
    setBusy(true);
    setRowError(null);
    setResult({ phase: 'idle' });
    const r = await api<Reply>(remove ? '/api/addresses/remove' : '/api/addresses', { method: 'POST', body: { address: item } });
    setBusy(false);
    if (r.status !== 200) return setRowError({ address: item, text: why(r) });
    show(r.body.approved ?? []);
    requestAnimationFrame(() => items.current?.querySelector<HTMLElement>(`[data-address="${CSS.escape(item)}"] button`)?.focus());
  };

  return (
    <Block title="Web addresses" note="Where these settings open">
      <p className="m-0 border-b border-border px-4 py-3">
        These settings open at this computer's own address and name by themselves. Approve any other address you open them at here, such as your own web address. Players need no approval.
      </p>
      {loadError && (
        <p className="m-0 border-b border-border px-4 py-3">
          <StateLine tone="danger">{loadError}</StateLine>
        </p>
      )}
      {!!list?.length && (
        <ul ref={items} aria-label="Addresses you approved" className="m-0 list-none border-b border-border p-0">
          {list.map((i) => (
            <li key={i.address} data-address={i.address} className={cn(row, 'flex flex-wrap items-center justify-between gap-x-4 gap-y-1')}>
              <span role={i.removed ? 'status' : undefined} className={cn('min-w-0 [overflow-wrap:anywhere]', !i.removed && 'font-medium')}>
                {i.removed ? `Removed ${i.address}.` : i.address}
              </span>
              <Button kind="quiet" disabled={busy} onClick={() => void change(i.address, !i.removed)}>
                {i.removed ? 'Undo' : 'Remove'}
                <span className="sr-only">{i.removed ? ` removing ${i.address}` : ` ${i.address}`}</span>
              </Button>
              {rowError?.address === i.address && (
                <p role="alert" className="m-0 basis-full text-[13px] font-medium text-danger">
                  {rowError.text}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      <form noValidate onSubmit={approve} data-search-target="web-addresses" className="flex flex-col gap-4 p-4">
        <TextField
          label="Address to approve"
          inputMode="url"
          autoComplete="off"
          wrapClass="max-w-[420px]"
          hint="As your browser shows it, such as https://kaiju.example.org"
          value={address}
          error={error}
          onChange={(e) => setAddress(e.target.value)}
        />
        <FormFooter result={result} busyText="Saving…">
          <Button type="submit" disabled={result.phase === 'busy'}>
            Approve
          </Button>
        </FormFooter>
      </form>
    </Block>
  );
}
