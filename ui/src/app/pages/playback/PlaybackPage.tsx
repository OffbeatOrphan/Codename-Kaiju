// The Playback page: the Ambush switch and the name lookup's switch, each worded by what it costs, saving at
// once; what a clicked list entry that fails or is slow does; "How the list looks" (the shared Entry style, edited as a draft with its preview in the rail); and the
// Yamata Reactor's tuning numbers. The rail shows the Play entry as a player lists it, then the list preview.
import { useEffect, useState } from 'react';
import { Block, MainAndRail, PageHead } from '@/components/layout';
import { SavingSwitch } from '@/components/SavingSwitch';
import { UnsavedBar, type DraftState } from '@/components/UnsavedBar';
import { useAuth } from '@/auth/auth';
import { SignInForm } from '@/auth/SignIn';
import type { Page } from '@/pages';
import { loadPlayback, saveEntryStyle, saveHeadStart, saveOddNamesLookedUp, type EntryStyle, type Playback } from './api';
import { ClickedEntry } from './ClickedEntry';
import { DistributorTuning } from './DistributorTuning';
import { EntryStylePicker, EntryStylePreview, useEntryPreviews } from './EntryStyle';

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
        label="Ambush"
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

/** When odd Source names are looked up (the name lookup): before the list goes out (on, the default) or when a
 *  Source is about to play. Shown once the settings are in: the Ambush's block says loading, signed out or failed. */
function NameLookup({ playback, setPlayback }: { playback: Playback; setPlayback: (p: Playback) => void }) {
  return (
    <div data-search-target="name-lookup" className="flex flex-col gap-2 px-4 py-3">
      <SavingSwitch
        label="Check Source names before showing the list"
        cost="The list can take up to 2 seconds longer when a title is first opened each day, or while TMDB or TVDB doesn't answer"
        checked={playback.oddNamesLookedUp === 'before-list'}
        save={async (on) => setPlayback(await saveOddNamesLookedUp(on ? 'before-list' : 'at-play'))}
        describedBy="name-check-means"
      />
      <p id="name-check-means" className="m-0 text-[13px] text-text-muted">
        {playback.oddNamesLookedUp === 'before-list'
          ? "Sources named as a different film or show are left out. Sources whose name can't be confirmed are marked “CAUTION: Possible Imposter Title” and tried last."
          : "The list shows at once, and every Source whose name doesn't fit the title shows “CAUTION: Possible Imposter Title”. Names are checked when a Source is about to play: one named as a different film or show is skipped, and one whose name can't be confirmed is tried last."}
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

export function PlaybackPage({ page }: { page: Page }) {
  const { status } = useAuth();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [styleDraft, setStyleDraft] = useState<EntryStyle | null>(null);
  const [styleSave, setStyleSave] = useState<DraftState>({ phase: 'clean' });
  const previews = useEntryPreviews(status === 'authenticated');

  useEffect(() => {
    if (status === 'loading') return;
    setStyleDraft(null);
    setStyleSave({ phase: 'clean' });
    if (status === 'unreachable') return setLoad({ state: 'failed', why: "Codename: Kaiju didn't answer. Check it is running, then reload." });
    if (status === 'setup_required') return setLoad({ state: 'failed', why: 'Codename: Kaiju has no login yet. Finish setup first.' });
    if (status !== 'authenticated') return setLoad({ state: 'signed-out' });
    setLoad({ state: 'loading' });
    loadPlayback().then(
      (playback) => setLoad({ state: 'ready', playback }),
      (e: Error) => setLoad({ state: 'failed', why: e.message }),
    );
  }, [status]);

  const savedStyle: EntryStyle = load.state === 'ready' ? load.playback.entryStyle : 'detailed';
  const style: EntryStyle = styleDraft ?? savedStyle;
  const styleDirty = load.state === 'ready' && style !== savedStyle;
  const styleBar: DraftState =
    styleSave.phase === 'saving'
      ? styleSave
      : styleDirty
        ? styleSave.phase === 'failed'
          ? styleSave
          : { phase: 'dirty' }
        : styleSave.phase === 'saved'
          ? styleSave
          : { phase: 'clean' };

  const pickStyle = (next: EntryStyle) => {
    const same = next === savedStyle;
    setStyleDraft(same ? null : next);
    if (styleSave.phase !== 'saving') setStyleSave(same ? { phase: 'clean' } : { phase: 'dirty' });
  };

  const saveStyle = async () => {
    setStyleSave({ phase: 'saving' });
    try {
      const playback = await saveEntryStyle(style);
      setLoad({ state: 'ready', playback });
      setStyleDraft(null);
      setStyleSave({ phase: 'saved' });
    } catch (e) {
      setStyleSave({ phase: 'failed', error: (e as Error).message });
    }
  };

  const discardStyle = () => {
    setStyleDraft(null);
    setStyleSave({ phase: 'clean' });
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHead title={page.title} sub={page.summary} />
      <MainAndRail
        main={
          <>
            <Block title="Starting a play" note="Saves at once">
              <HeadStart load={load} setPlayback={(playback) => setLoad({ state: 'ready', playback })} />
            </Block>
            {load.state === 'ready' && (
              <>
                <Block title="Checking names" note="Saves at once">
                  <NameLookup playback={load.playback} setPlayback={(playback) => setLoad({ state: 'ready', playback })} />
                </Block>
                <Block title="Clicking a list entry" note="For any entry but Pulse Hunt. The choice saves at once.">
                  <ClickedEntry playback={load.playback} setPlayback={(playback) => setLoad({ state: 'ready', playback })} />
                </Block>
                <EntryStylePicker
                  value={style}
                  onChange={pickStyle}
                  after={
                    <>
                      <UnsavedBar state={styleBar} onSave={saveStyle} onDiscard={discardStyle} className={styleBar.phase === 'clean' ? '' : 'mt-3'} />
                      {/* Below 1280px the rail goes under the page: the preview stays right under the picker instead. */}
                      <EntryStylePreview style={style} previews={previews} className="mt-8 flex xl:hidden" />
                    </>
                  }
                />
                <Block title="Yamata Reactor" note="Shares out your Usenet connections. Playing always comes first.">
                  <DistributorTuning />
                </Block>
              </>
            )}
          </>
        }
        rail={
          <>
            <PlayEntry />
            {load.state === 'ready' && <EntryStylePreview style={style} previews={previews} className="hidden xl:sticky xl:top-4 xl:flex" />}
          </>
        }
      />
    </div>
  );
}
