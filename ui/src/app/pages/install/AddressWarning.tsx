// The address warning: on an installed computer, when the computer's address (as Codename: Kaiju's helper
// found it) is not the one a Device profile's player last reached Codename: Kaiju at, that profile's link points to
// nothing. The Install page (on the profile's row) and the Status page say so in plain words, with the profile's new link
// to add on its player. Each profile keeps its own player's address, so one screen's requests never hide another's
// warning. The server decides (each profile's `tvAddress` on /api/install/link, src/routes/install.ts); it says nothing
// before a profile's player has used Codename: Kaiju or without the helper.
import { Link } from 'react-router';
import { StateLine } from '@/components/form';
import { api } from '@/lib/api';
import { useEffect, useId, useState } from 'react';

export function AddressWarning({ name, tvAddress }: { name: string; tvAddress: string }) {
  return (
    <div className="flex flex-col gap-1">
      <StateLine tone="warn">This computer's address changed, so the {name} link no longer reaches Codename: Kaiju.</StateLine>
      <p className="m-0 [overflow-wrap:anywhere]">Its player still opens Codename: Kaiju at {tvAddress}. Add the new link below on that player in place of the old one.</p>
    </div>
  );
}

type Moved = { name: string; url: string; tvAddress: string };

/** For the Status page: one warning, with the new link, for each profile whose link no longer works; else nothing. */
export function TvLinkWarning() {
  const [moved, setMoved] = useState<Moved[]>([]);
  useEffect(() => {
    void api<{ url?: string | null; profiles?: { name: string; url: string; tvAddress?: string }[] }>('/api/install/link').then((r) => {
      if (r.status === 200 && r.body.url && r.body.profiles) {
        setMoved(r.body.profiles.filter((p): p is Moved => !!p.tvAddress));
      }
    });
  }, []);
  return (
    <>
      {moved.map((m) => (
        <MovedLink key={m.url} moved={m} />
      ))}
    </>
  );
}

function MovedLink({ moved }: { moved: Moved }) {
  const id = useId();
  return (
    <section aria-labelledby={`${id}-title`} className="flex max-w-[860px] flex-col gap-3 rounded-sm border border-border-strong bg-surface px-4 py-3">
      <h2 id={`${id}-title`} className="m-0 text-[17px] leading-6 font-bold [overflow-wrap:anywhere]">
        The {moved.name} link
      </h2>
      <AddressWarning name={moved.name} tvAddress={moved.tvAddress} />
      <label htmlFor={`${id}-link`} className="sr-only">
        New manifest link
      </label>
      <textarea
        id={`${id}-link`}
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
