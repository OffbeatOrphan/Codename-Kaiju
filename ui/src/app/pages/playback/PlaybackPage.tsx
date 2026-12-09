// The Playback page: one Head start switch, worded by what it costs, saving at once. The rail shows the
// Play entry as a player lists it.
import { useEffect, useState } from 'react';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import { SavingSwitch } from '@/components/SavingSwitch';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import { loadPlayback, saveHeadStart, type Playback } from './api';

type Load = { state: 'loading' } | { state: 'signed-out' } | { state: 'failed'; why: string } | { state: 'ready'; playback: Playback };

function HeadStart({ load, setPlayback }: { load: Load; setPlayback: (p: Playback) => void }) {
  if (load.state === 'loading') return <p className="m-0 px-4 py-3 text-text-muted">Loading…</p>;
  if (load.state === 'signed-out') {
    return (
      <>
        <p className="m-0 px-4 pt-3">Sign in to change this.</p>
        <SignInForm />
      </>
    );
  }
  if (load.state === 'failed') return <p className="m-0 px-4 py-3 text-danger">Couldn't load the setting: {load.why}</p>;
  const { playback } = load;
  return (
    <div data-search-target="head-start" className="flex flex-col gap-2 px-4 py-3">
      <SavingSwitch
        label="Head start"
        cost={`Start checking when a title is opened: about ${playback.downloads} indexer downloads each time`}
        checked={playback.headStart}
        save={async (on) => setPlayback(await saveHeadStart(on))}
        describedBy="head-start-means"
      />
      <p id="head-start-means" className="m-0 text-[13px] text-text-muted">
        {playback.headStart
          ? 'A title is often ready by the time you press Play.'
          : 'Checking starts when you press Play, so the first play of a title takes longer. It still plays.'}
      </p>
    </div>
  );
}

function PlayEntry() {
  return (
    <Block title="In your player" note="First in every title's list">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 px-4 py-3">
        <span className="font-semibold whitespace-nowrap">Pulse Hunt</span>
        <span className="text-text-muted">Codename: Kaiju plays the first Source with a pulse</span>
      </div>
    </Block>
  );
}

export function PlaybackPage() {
  const { status } = useAuth();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  useEffect(() => {
    if (status === 'loading') return;
    if (status === 'unreachable') return setLoad({ state: 'failed', why: "Codename: Kaiju didn't answer. Check it is running, then reload." });
    if (status === 'setup_required') return setLoad({ state: 'failed', why: 'Codename: Kaiju has no login yet. Finish setup first.' });
    if (status !== 'authenticated') return setLoad({ state: 'signed-out' });
    setLoad({ state: 'loading' });
    loadPlayback().then(
      (playback) => setLoad({ state: 'ready', playback }),
      (e: Error) => setLoad({ state: 'failed', why: e.message }),
    );
  }, [status]);
  return (
    <div className="flex flex-col gap-6">
      <PageHead title="Playback" sub="How Codename: Kaiju starts a play." />
      <MainAndRail
        main={
          <Block title="Starting a play" note="Saves at once">
            <HeadStart load={load} setPlayback={(playback) => setLoad({ state: 'ready', playback })} />
          </Block>
        }
        rail={<PlayEntry />}
      />
    </div>
  );
}
