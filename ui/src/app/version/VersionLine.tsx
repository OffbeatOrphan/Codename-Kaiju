// The line at the top of every page while a newer Version is out: "Codename: Kaiju 0.1.2 is out", What
// changed, Update now, Not now. While an update is under way, and until Close once it ended, how it goes stands in its
// place.
import { useState } from 'react';
import { Button, StateLine } from '@/components/form';
import { Dialog } from '@/components/Dialog';
import { cn } from '@/lib/utils';
import { useRepairLine } from '@/shell/repairLine';
import { isUnderWay, useNewestVersion, type Update } from './newest';
import { goBackLoses, goBackNoLoginWarning } from './goBackWarning';
import { WhatChanged } from './Notes';

/** To the page, when the button that was clicked is gone. */
const toMain = () => document.getElementById('main')?.focus({ preventScroll: true });

function Wrong({ children }: { children?: string }) {
  if (!children) return null;
  return (
    <p role="alert" className="order-last m-0">
      <StateLine tone="danger">{children}</StateLine>
    </p>
  );
}

/**
 * A click that stops Codename: Kaiju for about a minute: it starts at once, and asks first only while a video plays. While the
 * Kaiju Version Helper needs a repair by hand (its panel) it cannot work, so words stand in the button's place until
 * the helper answers.
 */
function StartButton({ what, version, kind, describedBy, loses = '' }: {
  what: 'update' | 'go-back'; version: string; kind: 'primary' | 'secondary'; describedBy?: string;
  /** What else is lost, said in the question too. */
  loses?: string;
}) {
  const { update, notBack, send } = useNewestVersion();
  const repair = useRepairLine();
  const [asks, setAsks] = useState(false);
  const [wrong, setWrong] = useState<string>();
  const [busy, setBusy] = useState(false);
  const instead = notBack ? 'Not back yet'
    : update?.phase === 'asks' ? 'Waiting for your answer above'
    : isUnderWay(update) ? 'An update is under way'
    : repair ? 'Repair updates first' : null;
  if (instead) return <span className="inline-flex min-h-8 items-center text-text-muted">{instead}</span>;
  const start = async (anyway: boolean) => {
    setBusy(true);
    const r = await send(what, { version, anyway });
    setBusy(false);
    setAsks(r.playing === true);
    setWrong(r.wrong);
    if (!r.playing && !r.wrong) toMain();
  };
  const verb = what === 'update' ? 'Update' : 'Go back';
  return (
    <>
      <Button kind={kind} disabled={busy} aria-describedby={describedBy} onClick={() => start(false)}>
        {what === 'update' ? 'Update now' : `Go back to ${version}`}
      </Button>
      <Wrong>{wrong}</Wrong>
      <Dialog open={asks} onClose={() => setAsks(false)} title={`${verb} to Codename: Kaiju ${version}`}>
        <p className="m-0">A video is playing; it will stop for about a minute. {loses && `${loses} `}{verb} anyway?</p>
        <div className="mt-5 flex flex-wrap gap-3">
          <Button kind="primary" disabled={busy} onClick={() => start(true)}>
            {verb} anyway
          </Button>
          <Button onClick={() => setAsks(false)}>Cancel</Button>
        </div>
      </Dialog>
    </>
  );
}

export function UpdateNow({ kind = 'primary' }: { kind?: 'primary' | 'secondary' }) {
  const { newest } = useNewestVersion();
  return newest && <StartButton what="update" version={newest.version} kind={kind} />;
}

/** The login file is put back with the settings, and the install links are in it. */
const LINKS_GO_BACK = 'Install links go back too: one replaced since then works again, and its new link stops.';

/** Back to the Version before, with the settings copied before the update from it. */
export function GoBack({ running }: { running: string | null }) {
  const { before, update } = useNewestVersion();
  const repair = useRepairLine();
  if (!before || !running || isUnderWay(update)) return null;
  if (repair) return <p className="m-0 text-text-muted">To go back to {before}, repair updates first</p>;
  const noLogin = goBackNoLoginWarning(before);
  return (
    <div className="flex flex-col items-start gap-2">
      <StartButton what="go-back" version={before} kind="secondary" describedBy="go-back-loses" loses={goBackLoses(running, before, LINKS_GO_BACK)} />
      <p id="go-back-loses" className="m-0">
        Going back to {before} brings back the settings from before the update to {running}. Settings changed since then are lost. {LINKS_GO_BACK}
        {noLogin && (
          <>
            {' '}
            <StateLine tone="warn" className="mt-2 flex">
              {noLogin}
            </StateLine>
          </>
        )}
      </p>
    </div>
  );
}

const LONG = 160;

/**
 * What failed, for the line: the helper's sentences can hold up to 500 letters of Docker's own words after a ": ". A long
 * one is cut there (never at the ": " inside the app's name), but for "Codename: Kaiju 0.1.1 runs again, but: …", which says
 * that the old Version is not all right either.
 */
function inShort(failed: string): string {
  if (failed.length <= LONG) return failed;
  const but = /(Codename: Kaiju \S+ runs again, but): /.exec(failed);
  let words = (but ? failed.slice(0, but.index) : failed).split(/: (?!Kaiju\b)/)[0].trim();
  if (words.length > LONG) words = `${words.slice(0, LONG)}…`;
  else if (words && !words.endsWith('.')) words += '.';
  return [words, but && `${but[1]} not everything works.`, 'The details are on the Account page.'].filter(Boolean).join(' ');
}

/** Where what did not work can be tried again: only what is offered there now, so not while a repair comes first. */
function useTryAgain({ retry }: Update): string | null {
  const { newest, before } = useNewestVersion();
  const repair = useRepairLine();
  if (!retry || repair) return null;
  if (retry.what === 'go-back') return before === retry.to ? 'You can try again on the Account page.' : null;
  if (newest?.version !== retry.to) return null;
  return newest.line ? 'You can try again later with Update now.' : `To try ${retry.to} again, go to the Account page.`;
}

/** How the update goes, or how it ended; the second try's question while a video plays. */
function UpdateLine({ update }: { update: Update }) {
  const { send } = useNewestVersion();
  const more = useTryAgain(update) ?? update.note;
  const [wrong, setWrong] = useState<string>();
  const click = async (what: 'close' | 'update') => {
    const r = await send(what, { anyway: true });
    setWrong(r.wrong);
    if (!r.wrong) toMain();
  };
  const done = update.phase === 'done';
  const asks = update.phase === 'asks';
  const bad = done && !update.ok;
  return (
    <section
      aria-label="Update"
      className={cn(
        'flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-l-4 border-border py-2 pr-3 pl-4',
        bad || asks ? 'border-l-warn bg-warn-soft' : 'border-l-accent bg-accent-soft',
      )}
    >
      <div role="status" className="flex min-h-8 min-w-0 flex-col justify-center gap-1 [overflow-wrap:anywhere]">
        <StateLine tone={bad || asks ? 'warn' : done ? 'ok' : 'checking'}>{update.words}</StateLine>
        {update.failed && <p className="m-0">What failed: {inShort(update.failed)}</p>}
        {more && <p className="m-0">{more}</p>}
      </div>
      {(done || asks) && (
        <div className="flex items-center gap-x-4">
          {asks && (
            <Button kind="primary" onClick={() => click('update')}>
              Update anyway
            </Button>
          )}
          <Button kind="quiet" onClick={() => click('close')}>
            {asks ? 'Not now' : 'Close'}
          </Button>
        </div>
      )}
      <Wrong>{wrong}</Wrong>
    </section>
  );
}

export function VersionLine() {
  const { newest, update, notBack, send } = useNewestVersion();
  const [error, setError] = useState<string>();
  if (notBack) return null; // the panel below says so
  if (update) return <UpdateLine update={update} />;
  if (!newest?.line) return null;
  const hide = async () => {
    const { wrong } = await send('not-now', { version: newest.version });
    setError(wrong);
    if (!wrong) toMain(); // the button is gone
  };
  return (
    <section aria-label="New version" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-l-4 border-border border-l-accent bg-accent-soft py-2 pr-3 pl-4">
      <p className="m-0 font-semibold">Codename: Kaiju {newest.version} is out</p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <WhatChanged newest={newest} />
        <UpdateNow />
        <Button kind="quiet" onClick={hide}>
          Not now
        </Button>
      </div>
      <Wrong>{error}</Wrong>
    </section>
  );
}
