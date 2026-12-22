// Install: each Device profile's manifest link (the default first, marked so), built from the configured base URL or the address other
// devices on the network reach this computer at (on an installed computer, the address the Installer's helper found),
// never localhost, with the address it used said in words. It is also
// setup's last screen; while setup can't play yet it is locked with the reason, as Poke the Beast and install is. When it can't
// tell the computer's address (opened at localhost in a container, no BASE_URL), it asks for it:
// prefilled from what the browser shows, tested and saved as the base URL, then the links show. Each profile's row
// warns on its own when its own player still opens Codename: Kaiju at an old address.
import { useEffect, useId, useRef, useState } from 'react';
import { Block, MainAndRail, PageHead, box } from '@/components/layout';
import { Button, FormFooter, StateLine, TextField, type SaveResult } from '@/components/form';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useSetupState } from '@/setup/useSetupState';
import { lockReason } from '@/setup/lock';
import { Locked } from '@/setup/TryIt';
import { AddressWarning } from './AddressWarning';
import { DefaultTag } from '@/components/DefaultTag';
import { Dialog } from '@/components/Dialog';

type From = 'base-url' | 'saved' | 'helper' | 'browser' | 'lan';
/** A Device profile's link; `tvAddress`: its player still uses another address (the address warning). */
type ProfileLink = { key: string; name: string; default: boolean; url: string; tvAddress?: string };
type Link = { url: string; address: string; from: From; profiles: ProfileLink[] } | { url: null; why: string; askAddress?: boolean };

const FROM: Record<From, string> = {
  'base-url': 'Built from BASE_URL',
  saved: 'Built from the address you saved',
  helper: "Built from this computer's address on your network, which Codename: Kaiju's helper found",
  browser: 'Built from the address you opened Codename: Kaiju at',
  lan: "Built from this computer's network address",
};

/** "This computer's address": typed (prefilled from the browser's address bar), tested by Codename: Kaiju, then saved. */
function AddressForm({ why, onSaved, initial }: { why?: string; onSaved: () => void; initial?: string }) {
  const [address, setAddress] = useState(initial ?? window.location.origin);
  const [result, setResult] = useState<SaveResult>({ phase: 'idle' });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setResult({ phase: 'busy' });
    const r = await api<{ ok?: boolean; message?: string; error?: string }>('/api/install/address', { method: 'POST', body: { address } });
    if (r.status === 200 && r.body.ok) return onSaved();
    setResult({ phase: 'done', ok: false, text: r.body.message ?? r.body.error ?? `Codename: Kaiju answered ${r.status}.` });
  };
  return (
    <form noValidate onSubmit={save} data-search-target="install-address" className="flex flex-col gap-4 p-4">
      {why && <StateLine tone="warn">{why}</StateLine>}
      <TextField
        label="This computer's address"
        inputMode="url"
        autoComplete="off"
        wrapClass="max-w-[420px]"
        hint="The address other devices on your network open Codename: Kaiju at, with its port"
        value={address}
        onChange={(e) => setAddress(e.target.value)}
      />
      <FormFooter result={result}>
        <Button kind="primary" type="submit" disabled={result.phase === 'busy'}>
          Test and save
        </Button>
      </FormFooter>
    </form>
  );
}

/** "New link": warns first, naming the profile, that its Player must add the add-on again; only then is the link replaced. */
function NewLinkDialog({ profile, open, onClose, onRenewed, finalFocus }: {
  profile: ProfileLink; open: boolean; onClose: () => void; onRenewed: (newKey: string) => void; finalFocus: React.RefObject<HTMLElement | null>;
}) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const close = () => { setError(undefined); onClose(); };
  const go = async () => {
    setBusy(true);
    setError(undefined);
    const r = await api<{ key?: string; message?: string; error?: string }>(`/api/profiles/${encodeURIComponent(profile.key)}/new-link`, { method: 'POST', body: {} });
    setBusy(false);
    if (r.status === 200 && r.body.key) return onRenewed(r.body.key);
    setError(r.body?.message ?? r.body?.error ?? `Codename: Kaiju answered ${r.status}.`);
  };
  return (
    <Dialog open={open} onClose={close} finalFocus={finalFocus} title={`Make a new link for ${profile.name}?`}>
      <div className="flex flex-col gap-3">
        <p className="m-0">
          The player on {profile.name} must add the add-on again with the new link. Its old link stops working at once: until then that player shows no list, and a video it is playing stops.
        </p>
        <p className="m-0 text-text-muted">
          {profile.name} keeps its name and its settings{profile.default ? ', and stays the default profile' : ''}. Other profiles' links are not touched.
        </p>
        {error && <div role="alert"><StateLine tone="danger">{error}</StateLine></div>}
        <div className="flex flex-wrap items-center gap-3">
          <Button kind="danger" onClick={go} disabled={busy}>
            Make a new link for {profile.name}
          </Button>
          <Button onClick={close}>Cancel</Button>
        </div>
      </div>
    </Dialog>
  );
}

/** One Device profile's row: its name (the default marked so), its address warning, its link and Copy link. */
function ProfileRow({ profile, first, only, fresh, onRenewed }: { profile: ProfileLink; first: boolean; only: boolean; fresh: boolean; onRenewed: (newKey: string) => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const copyButton = useRef<HTMLButtonElement>(null);
  // Where focus goes as the dialog closes: the button that opened it, or, once the link is new, its Copy link.
  const focusTo = useRef<HTMLElement | null>(null);
  const id = useId();
  const url = profile.url;
  const copy = async () => {
    try {
      // The clipboard API needs a secure page; a LAN address over http is not one, so select the text and copy it.
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(url);
      else {
        input.current?.select();
        if (!document.execCommand('copy')) throw new Error('no copy');
      }
      setCopied('Copied.');
    } catch {
      input.current?.select();
      setCopied('Selected: press Ctrl+C to copy it.');
    }
  };
  return (
    <section aria-labelledby={`${id}-name`} className="border-b border-border last:border-b-0">
      <div className="flex flex-col gap-3 px-4 py-3">
        <div>
          <h3 className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px] leading-6 font-semibold">
            <span id={`${id}-name`} className="min-w-0 [overflow-wrap:anywhere]">
              {profile.name}
            </span>
            {profile.default && <DefaultTag />}
          </h3>
          {/* Always here, so a screen reader hears the words come. */}
          <div role="status" aria-live="polite" className={cn(fresh && 'mt-3')}>
            {fresh && (
              <StateLine tone="ok">
                New link made. Add it to the player on {profile.name}: in Stremio, paste it into the add-on search box, then press Install. The old link no longer works.
              </StateLine>
            )}
          </div>
        </div>
        {profile.tvAddress && <AddressWarning name={profile.name} tvAddress={profile.tvAddress} />}
        <label htmlFor={`${id}-link`} className="sr-only">
          Manifest link for {profile.name}
        </label>
        {/* The whole link, wrapped: a read-only box that grows to fit it, so it can be read before it is copied. */}
        <textarea
          id={`${id}-link`}
          data-search-target={first ? 'manifest-link' : undefined}
          ref={input}
          readOnly
          rows={1}
          value={url}
          spellCheck={false}
          onFocus={(e) => e.currentTarget.select()}
          className="field-sizing-content min-h-9 w-full min-w-0 resize-none rounded-sm border border-border-strong bg-surface px-3 py-2 font-mono text-[13px] leading-5 break-all text-text"
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-raised px-4 py-2.5">
        {/* One primary button per area: with several rows, no row's Copy link outranks another's. */}
        <Button ref={copyButton} kind={only ? 'primary' : 'secondary'} onClick={copy} aria-describedby={`${id}-name`}>
          Copy link
        </Button>
        <p role="status" aria-live="polite" className="m-0 min-w-0 text-[14px]">
          {copied && <StateLine tone="ok">{copied}</StateLine>}
        </p>
        <Button kind="quiet" className="ml-auto" onClick={(e) => { focusTo.current = e.currentTarget; setAsking(true); }} aria-label={`New link for ${profile.name}`}>
          New link
        </Button>
      </div>
      <NewLinkDialog
        profile={profile}
        open={asking}
        finalFocus={focusTo}
        onClose={() => setAsking(false)}
        onRenewed={(k) => { focusTo.current = copyButton.current; setCopied(null); setAsking(false); onRenewed(k); }}
      />
    </section>
  );
}

function ManifestLinks({ link, onAddressSaved }: { link: Link; onAddressSaved: () => void }) {
  const [changing, setChanging] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  if (link.url === null) {
    if (link.askAddress) return <AddressForm why={link.why} onSaved={onAddressSaved} />;
    return <div className="px-4 py-3"><StateLine tone="warn">{link.why}</StateLine></div>;
  }
  if (changing) return <AddressForm initial={link.address} onSaved={() => { setChanging(false); onAddressSaved(); }} />;
  return (
    <>
      <div className="flex flex-col gap-1 border-b border-border px-4 py-3">
        <p className="m-0">Add each profile's link to the player on that profile's screen. In Stremio, paste the link into the add-on search box, then press Install.</p>
        <p className="m-0 text-[13px] text-text-muted">Use a separate player account or profile on each screen so cloud-synced players keep each Biome on its own screen.</p>
        <p className="m-0 text-[13px] text-text-muted [overflow-wrap:anywhere]">
          {FROM[link.from]}, {link.address}. Other devices on your network open Codename: Kaiju at this address. Codename: Kaiju is for use at home. Don't forward its port from your router.
          {link.from === 'saved' && (
            <>
              {' '}
              <Button kind="quiet" className="text-[13px]" onClick={() => setChanging(true)}>
                Change it
              </Button>
            </>
          )}
        </p>
      </div>
      {/* By place and name, not by install key: a new link changes the key, and its row, with the focus in it, stays. */}
      {link.profiles.map((p, i) => (
        <ProfileRow key={`${i} ${p.name}`} profile={p} first={i === 0} only={link.profiles.length === 1} fresh={fresh === p.key} onRenewed={(k) => { setFresh(k); onAddressSaved(); }} />
      ))}
    </>
  );
}

export function InstallPage() {
  const { status } = useAuth();
  const { state, error } = useSetupState();
  const [link, setLink] = useState<Link | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const unlocked = !!state?.installUnlocked;
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!unlocked) return;
    void api<Link & { message?: string }>('/api/install/link').then((r) => {
      if (r.status === 200) setLink(r.body);
      else if (r.status !== 401) setLinkError(r.body?.message ?? `Codename: Kaiju answered ${r.status}. Reload this page.`);
    });
  }, [unlocked, asked]);

  const reason = state && lockReason(state);
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="Install" sub="Add Codename: Kaiju to your player." />
      <MainAndRail
        main={
          status === 'setup_required' ? (
            <Locked reason="Create your login first" to="/setup/login" toLabel="Go to Create login">
              <p className="m-0 text-text-muted">Codename: Kaiju has no login yet. Setup makes it first, then connects what Codename: Kaiju needs to play.</p>
            </Locked>
          ) : status === 'login_required' ? (
            <section aria-label="Sign in" className={cn(box, 'overflow-hidden')}>
              <p className="m-0 px-4 pt-4">Sign in with Codename: Kaiju's login to see its manifest link.</p>
              <SignInForm />
            </section>
          ) : status === 'unreachable' ? (
            <StateLine tone="danger">Codename: Kaiju didn't answer. Check it is running, then reload this page.</StateLine>
          ) : error || linkError ? (
            <StateLine tone="danger">{error ?? linkError}</StateLine>
          ) : !state ? null : reason ? (
            <Locked reason={reason}>
              <p className="m-0 text-text-muted">The manifest link appears once Codename: Kaiju can play: when the Usenet provider, the TMDB key and an indexer have passed.</p>
            </Locked>
          ) : (
            <Block title="Manifest links" note="One for each Biome">
              {link ? (
                <ManifestLinks link={link} onAddressSaved={() => setAsked((n) => n + 1)} />
              ) : (
                <p role="status" className="m-0 px-4 py-3 text-text-muted">
                  Making the links…
                </p>
              )}
            </Block>
          )
        }
      />
    </div>
  );
}
