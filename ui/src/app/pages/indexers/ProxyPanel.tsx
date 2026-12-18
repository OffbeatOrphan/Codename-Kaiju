// Advanced: the indexer proxy, closed by default. For an indexer that blocks your address:
// the proxy's address (empty: off) and the indexers whose searches go through it, saved with one button. Its trigger
// is the search box's `indexer-proxy` target.
import { useEffect, useId, useState, type FormEvent } from 'react';
import { Collapsible } from '@base-ui/react/collapsible';
import { ChevronRight } from 'lucide-react';
import { Button, StateLine, TextField, type SaveResult } from '@/components/form';
import { row } from '@/components/layout';
import { cn } from '@/lib/utils';
import { saveProxy, type IndexerTable } from './api';

export function ProxyPanel({ table, onSaved }: { table: IndexerTable | null; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState('');
  const [through, setThrough] = useState<string[]>([]);
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const legend = useId();
  const proxy = table?.proxy;
  const using = table?.indexers.filter((i) => i.viaProxy) ?? [];

  // What is saved, whenever the table is read again (not while the viewer edits an open panel).
  useEffect(() => {
    if (!table || open) return;
    setAddress(table.proxy.address);
    setThrough(table.proxy.address ? table.indexers.filter((i) => i.viaProxy).map((i) => i.name) : table.indexers.map((i) => i.name));
  }, [table, open]);

  const summary = !proxy ? 'Loading…' : !proxy.address ? 'Off' : using.length === 1 ? `On for ${using[0].name}` : `On for ${using.length} indexers`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setResult({ phase: 'busy' });
    const r = await saveProxy(address.trim(), through);
    setResult({ phase: 'done', ok: r.ok, text: r.message });
    if (r.ok) onSaved();
  };

  return (
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <Collapsible.Trigger
        data-search-target="indexer-proxy"
        className={cn(row, 'group flex w-full cursor-pointer items-start justify-between gap-4 border-b-0 bg-transparent text-left text-text hover:bg-raised focus-visible:-outline-offset-2')}
      >
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="font-semibold">Indexer proxy</span>
          <span className="text-[13px] break-words text-text-muted">{summary}</span>
        </span>
        <ChevronRight aria-hidden size={18} className="mt-0.5 shrink-0 transition-transform duration-200 ease-out group-data-[panel-open]:rotate-90" />
      </Collapsible.Trigger>
      <Collapsible.Panel>
        <form noValidate onSubmit={submit} className="flex flex-col gap-4 border-t border-border px-4 pt-3 pb-4">
          <p className="m-0 text-[13px] text-text-muted">For an indexer that blocks your address: its searches and downloads go through this HTTP proxy.</p>
          {proxy?.fromEnv && <p className="m-0 text-[13px] font-medium">Set on this machine by PROXY_URL, so it can’t be changed here.</p>}
          <TextField
            label="Proxy address"
            autoComplete="off"
            hint={
              proxy?.hasLogin
                ? 'Its username and password are saved. A new address needs its own, like http://name:password@10.0.0.2:8888. Empty turns the proxy off.'
                : 'For example http://10.0.0.2:8888. Empty turns the proxy off.'
            }
            value={address}
            disabled={proxy?.fromEnv}
            onChange={(e) => setAddress(e.target.value)}
          />
          {/* Which indexers use it shows once there is an address, so a proxy that is off never looks set up. */}
          {table && table.indexers.length > 0 && address.trim() && (
            <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0" aria-labelledby={legend} disabled={proxy?.fromEnv}>
              <span id={legend} className="text-[13px] font-semibold">
                Indexers that use it
              </span>
              {table.indexers.map((i) => (
                <label key={i.name} className="flex min-h-8 cursor-pointer items-center gap-2.5 break-words">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-accent"
                    checked={through.includes(i.name)}
                    onChange={(e) => setThrough((t) => (e.target.checked ? [...t, i.name] : t.filter((n) => n !== i.name)))}
                  />
                  <span className="min-w-0">{i.name}</span>
                </label>
              ))}
            </fieldset>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button type="submit" disabled={result.phase === 'busy' || proxy?.fromEnv}>
              Save
            </Button>
            <div role="status" aria-live="polite" className="min-h-6 min-w-0 text-[14px]">
              {result.phase === 'busy' && <StateLine tone="checking">Saving…</StateLine>}
              {result.phase === 'done' && <StateLine tone={result.ok ? 'ok' : 'danger'}>{result.text}</StateLine>}
            </div>
          </div>
        </form>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
