// The address warning: on an installed computer, when the computer's address (as Codename: Kaiju's helper
// found it) is not the one a player last reached Codename: Kaiju at, the TV's link points to nothing. The Install page and
// the Status page say so in plain words, with the new link to add on the TV. The server decides (`tvAddress` on
// /api/install/link, src/routes/install.ts); it says nothing before any player has used Codename: Kaiju or without the helper.
import { Link } from 'react-router';
import { StateLine } from '@/components/form';
import { api } from '@/lib/api';
import { useEffect, useState } from 'react';

export function AddressWarning({ tvAddress }: { tvAddress: string }) {
  return (
    <div className="flex flex-col gap-1">
      <StateLine tone="warn">This computer's address changed, so the TV's link no longer reaches Codename: Kaiju.</StateLine>
      <p className="m-0 [overflow-wrap:anywhere]">The TV still opens Codename: Kaiju at {tvAddress}. Add the new link on the TV in place of the old one.</p>
    </div>
  );
}

/** For the Status page: the warning with the new link, or nothing when the TV's link still works. */
export function TvLinkWarning() {
  const [moved, setMoved] = useState<{ url: string; tvAddress: string } | null>(null);
  useEffect(() => {
    void api<{ url?: string | null; tvAddress?: string }>('/api/install/link').then((r) => {
      if (r.status === 200 && r.body.url && r.body.tvAddress) setMoved({ url: r.body.url, tvAddress: r.body.tvAddress });
    });
  }, []);
  if (!moved) return null;
  return (
    <section aria-labelledby="tv-link-title" className="flex max-w-[860px] flex-col gap-3 rounded-sm border border-border-strong bg-surface px-4 py-3">
      <h2 id="tv-link-title" className="m-0 text-[17px] leading-6 font-bold">
        The TV's link
      </h2>
      <AddressWarning tvAddress={moved.tvAddress} />
      <label htmlFor="new-manifest-link" className="sr-only">
        New manifest link
      </label>
      <textarea
        id="new-manifest-link"
        readOnly
        rows={1}
        value={moved.url}
        spellCheck={false}
        onFocus={(e) => e.currentTarget.select()}
        className="field-sizing-content min-h-9 w-full min-w-0 resize-none rounded-sm border border-border-strong bg-surface px-3 py-2 font-mono text-[13px] leading-5 break-all text-text"
      />
      <p className="m-0">
        <Link to="/install" className="font-semibold text-accent-text underline underline-offset-[3px]">
          Copy it on the Install page
        </Link>
      </p>
    </section>
  );
}
