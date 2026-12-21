/**
 * Codename: Kaiju's side of an update. Update now leaves one line in `update-request`, in
 * Codename: Kaiju's settings folder; the Kaiju Version Helper, outside Docker, does the work and tells how it goes in
 * `update-result.json`:
 *
 *   { "state": "updating" | "going back" | "updated" | "went back" | "nothing changed", "from": "0.1.1", "to": "0.1.2",
 *     "failed": "<plain words>", "again": true or false, "clickedAt": <the request file's time>, "at": <when told> }
 *
 * The result is data from outside Codename: Kaiju, so one of another form counts as none, and its words are only shown as text.
 * Codename: Kaiju keeps the click in `update-click.json`, its own file, as an update restarts it. A result answers a request
 * when it names that request file's time and the same `again`; the helper can write one ending twice.
 *
 * One more try: when the request is not taken within a minute, or the first try did not work, Codename: Kaiju fetches a
 * fresh helper for the rescue program (src/setup/helperRepair.ts) and leaves "update again to <number>". Only within an
 * hour of the click, and not while a video plays: then the page asks, and the try waits for the answer, or until no video
 * has played for QUIET_MS (the gap between two episodes does not count). After it everything stops. A second request
 * nobody takes is taken back after 10 minutes, when the helper would throw it away too; the pages then show the line to
 * paste in a terminal, until the helper is alive again and the fetched one was taken.
 *
 * Going back by hand: "go back" in the same file. Its result has `from` the Version left and `to` the one gone
 * back to, so `from` is higher; "went back" is then the good ending. It is never tried a second time. The settings that
 * come back hold the click of the update before: a click older than the result is over.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ALIVE_FILE, NEW_HELPER, isNewer, isVersion, readJson } from './newestVersion.js';
import { replaceFile } from '../utils/replaceFile.js';

const REQUEST_FILE = 'update-request';
const RESULT_FILE = 'update-result.json';
const CLICK_FILE = 'update-click.json';
const LOOK_MS = 5000;
/** The result names a request's time in whole seconds. */
const SAME_MS = 2000;
const MINUTE_MS = 60_000;
/** The second try starts only this long after the click. */
const HOUR_MS = 60 * MINUTE_MS;
/** As old as a request may be for the helper to take it (installer/codename_kaiju.py, REQUEST_AGE). */
const REQUEST_MS = 10 * MINUTE_MS;
const QUIET_MS = 2 * MINUTE_MS;
/** How long the helper may be between taking a request and telling so. */
const TAKING_MS = 30_000;

const FINAL = ['updated', 'went back', 'nothing changed'];
const STATES = ['updating', 'going back', ...FINAL];
const NO_ANSWER = 'The updater on the computer did not answer.';

interface Result {
  state: string;
  from: string | null;
  to: string;
  failed: string;
  again: boolean;
  clickedAt: number;
  at: string;
}

interface Click {
  from: string;
  to: string;
  /** Not ended yet. */
  open: boolean;
  /** When Update now was clicked, and when the last request was left, by Codename: Kaiju's clock. */
  at: number;
  askedAt: number;
  /** The last request file's own time, and the first one's. */
  asked: number;
  first: number;
  /** The second try was asked for. */
  again: boolean;
  /** The first request was not taken, and is taken back. */
  untaken?: boolean;
  /** When Codename: Kaiju stopped waiting for a helper that did not answer. */
  noAnswer?: number;
  /** The helper is back since. */
  answered?: boolean;
}

/** The page's word on an update: under way, waiting for an answer, or how it ended and not put away yet. */
export interface UpdateView {
  phase: 'working' | 'asks' | 'done';
  ok?: boolean;
  words: string;
  /** What failed, in the helper's words. */
  failed?: string;
  /** What happens without an answer ("asks"). */
  note?: string;
  /** What did not work, for the page to say where it can be tried again. */
  retry?: { what: 'update' | 'go-back'; to: string };
  /** The line to paste, for a page Codename: Kaiju stops answering. */
  repairLine?: string;
}

/** How the last update went, for the Account page. */
export interface LastUpdate {
  at: string;
  ok: boolean;
  words: string;
  failed: string;
}

interface UpdatingDeps {
  configDir: string;
  /** The Version that runs. */
  running: string;
  /** Whether a video is playing. */
  playing: () => boolean;
  fetchFreshHelper: () => Promise<unknown>;
  repairLine: (to: string) => string;
  /** A Version that was gone back from counts as Not now in the line. */
  hideInLine: (version: string) => void;
}

export class Updating {
  private click: Click | null;
  /** The ending last put away with Close. */
  private seen: unknown;
  private fetching = false;
  /** "Update anyway" to the second try's question. */
  private anyway = false;
  /** When a video was last seen playing while the second try waits; 0 when it does not wait for one. */
  private lastPlaying = 0;
  /** The going back whose Version was last hidden in the line. */
  private hidden?: string;

  constructor(private readonly deps: UpdatingDeps) {
    const kept = readJson(this.file(CLICK_FILE));
    const c = kept.click as Click | undefined;
    this.click = c && isVersion(c.from) && isVersion(c.to) && [c.at, c.askedAt, c.asked, c.first].every(Number.isFinite) ? c : null;
    this.seen = kept.seen;
  }

  start(): void {
    this.look();
    setInterval(() => this.look(), LOOK_MS).unref();
  }

  /** Leaves the request to update; throws when the settings folder cannot be written. */
  updateTo(version: string): void {
    this.begin(`update to ${version}`, version);
  }

  /** Leaves the request to go back to `version`, the one the helper names; throws as updateTo does. */
  goBackTo(version: string): void {
    this.begin('go back', version);
  }

  private begin(words: string, to: string): void {
    this.anyway = false;
    this.lastPlaying = 0;
    this.ask(words, { from: this.deps.running, to, open: true, at: Date.now(), again: false });
  }

  /** "Update anyway", to the question the second try waits with. */
  goOn(): void {
    this.anyway = true;
    this.look();
  }

  view(): UpdateView | null {
    this.look();
    const c = this.click;
    const r = this.result();
    if (c?.open) {
      if (this.lastPlaying) return { phase: 'asks',
        words: `The first try to update to ${c.to} didn't work. A video is playing; it will stop for about a minute. Update anyway?`,
        note: 'Without an answer, the update starts by itself once no video has played for 2 minutes, up to an hour after your click.' };
      const mine = r && this.answers(r, c) ? r : null;
      if (byHand(c) || mine?.state === 'going back') return this.working(c, goingBack(c));
      if (c.untaken) return this.working(c, `The updater did not answer, so Codename: Kaiju fetched a fresh one. Updating to ${c.to}: this can take a few minutes.`);
      if (c.again || this.fetching) return this.working(c, `The first try didn't work. Updating to ${c.to} once more: this can take a few minutes.`);
      return this.working(c);
    }
    if (r && !FINAL.includes(r.state)) return this.working(r, byHand(r) || r.state === 'going back' ? goingBack(r) : undefined);
    const end = this.ending();
    return !end || this.seen === end.key ? null : { phase: 'done', ok: end.ok, words: end.words, failed: end.failed, retry: end.retry };
  }

  last(): LastUpdate | null {
    const end = this.ending();
    return end && { at: end.at, ok: end.ok, words: end.words, failed: end.failed };
  }

  /** Close: how it ended is not shown again on every page. Not now to the second try's question ends the update. */
  close(): void {
    const phase = this.view()?.phase;
    if (phase === 'asks' && this.click) this.keep({ ...this.click, open: false }, this.seen);
    const end = this.ending();
    if (phase !== 'working' && end) this.keep(this.click, end.key);
  }

  /** The line to paste, while the helper has not answered a click since; else null. */
  repairLine(): string | null {
    this.look();
    const c = this.click;
    return c?.noAnswer && !c.answered ? this.deps.repairLine(higher(c)) : null;
  }

  private working(u: Move, words = `Updating to ${u.to}: Codename: Kaiju will be back in about a minute.`): UpdateView {
    return { phase: 'working', words, repairLine: this.deps.repairLine(higher(u)) };
  }

  /** Whether `r` tells about the click's last request. */
  private answers(r: Result, c: Click): boolean {
    return Math.abs(r.clickedAt - c.asked) < SAME_MS && r.again === c.again;
  }

  /** How the last update ended: in the helper's result, or Codename: Kaiju's own word when no helper answered the click. */
  private ending(): (LastUpdate & { key: string; retry?: UpdateView['retry'] }) | null {
    const c = this.click;
    const r = this.result();
    if (c?.noAnswer && !(r && r.clickedAt > c.first - SAME_MS)) {
      return { key: `no answer ${c.noAnswer}`, at: new Date(c.noAnswer).toISOString(), ok: false, words: nothingChanged(c), failed: NO_ANSWER, retry: retry(c) };
    }
    return r && FINAL.includes(r.state) ? { key: keyOf(r), at: r.at, ...ended(r) } : null;
  }

  private look(): void {
    try {
      const r = this.result();
      if (r?.state === 'went back') this.hide(r, higher(r)); // the Version left, whichever way
      if (this.click?.open) this.follow(this.click, r);
      else if (this.click?.noAnswer && !this.click.answered && this.helperIsBack(this.click.noAnswer)) this.keep({ ...this.click, answered: true }, this.seen);
    } catch (e) {
      console.warn(`⚠️  The update: ${(e as Error).message}`);
    }
  }

  /** Once for each ending: a settings folder that cannot be written is not tried at every look. */
  private hide(r: Result, version: string): void {
    if (this.hidden === keyOf(r)) return;
    this.hidden = keyOf(r);
    try {
      this.deps.hideInLine(version);
    } catch (e) {
      console.warn(`⚠️  The line still offers ${version}: ${(e as Error).message}`);
    }
  }

  /** What the open click needs next. */
  private follow(c: Click, r: Result | null): void {
    if (this.fetching) return;
    if (r && r.clickedAt > c.asked + SAME_MS) return this.end(c); // settings put back, with the click they were copied with
    if (r && this.answers(r, c)) {
      if (!FINAL.includes(r.state)) return;
      if (r.state === 'updated' || c.again || byHand(c)) return this.end(c);
    } else if (!c.untaken || c.again) {
      const age = Date.now() - c.askedAt;
      const last = c.again || byHand(c); // no try comes after it
      if (age < (last ? REQUEST_MS : MINUTE_MS)) return;
      const takenBack = this.takeBack();
      if (last) return this.end({ ...c, noAnswer: Date.now() });
      if (!takenBack && age < MINUTE_MS + TAKING_MS) return; // taken just now: its result is on its way
      c = { ...c, untaken: true };
      this.keep(c, this.seen);
    }
    this.tryAgain(c);
  }

  /** Whether the second try may start now: within the hour, and no video playing unless "Update anyway". */
  private mayTry(c: Click): boolean {
    const now = Date.now();
    if (!this.inTime(c)) return false;
    if (this.anyway) return true;
    if (this.deps.playing()) this.lastPlaying = now;
    return now - this.lastPlaying >= QUIET_MS;
  }

  private inTime(c: Click): boolean {
    const age = Date.now() - c.at;
    return age >= 0 && age <= HOUR_MS;
  }

  private tryAgain(c: Click): void {
    const stop = () => this.end(c.untaken ? { ...c, noAnswer: Date.now() } : c);
    if (!this.inTime(c)) return stop();
    if (!this.mayTry(c)) return;
    this.lastPlaying = 0;
    this.fetching = true;
    void this.deps.fetchFreshHelper()
      .then(() => {
        const r = this.result();
        const begun = r && this.answers(r, c) && !FINAL.includes(r.state); // the helper had just taken the first request
        // The fetch can take minutes: when the try may not start any more, the next look settles it.
        if (!begun && this.mayTry(c)) this.ask(`update again to ${c.to}`, { ...c, again: true });
      })
      .catch(err => {
        console.warn(`⚠️  The update is not tried again: ${err instanceof Error ? err.message : err}`);
        stop();
      })
      .catch(err => console.warn(`⚠️  Could not write ${CLICK_FILE}: ${err}`))
      .finally(() => { this.fetching = false; });
  }

  /** The click ended; kept in memory too, so a settings folder that cannot be written never makes the tries more. */
  private end(c: Click): void {
    this.lastPlaying = 0;
    this.click = { ...c, open: false };
    this.keep(this.click, this.seen);
  }

  /** Takes the request away before a helper does; false when it is gone already. */
  private takeBack(): boolean {
    try {
      fs.unlinkSync(this.file(REQUEST_FILE));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
  }

  /** Whether the helper gave a sign of life after `since`, and the one Codename: Kaiju fetched is no longer waiting. */
  private helperIsBack(since: number): boolean {
    const alive = fs.lstatSync(this.file(ALIVE_FILE), { throwIfNoEntry: false });
    return !!alive && alive.mtimeMs > since && !fs.lstatSync(this.file(NEW_HELPER), { throwIfNoEntry: false });
  }

  /** Writes the request whole or not at all. The click is kept first, with the request file's time. */
  private ask(words: string, click: Omit<Click, 'asked' | 'askedAt' | 'first'> & { first?: number }): void {
    const part = this.file(`.${REQUEST_FILE}.part`);
    fs.rmSync(part, { force: true });
    fs.writeFileSync(part, words + '\n', { mode: 0o600 });
    const asked = fs.statSync(part).mtimeMs;
    const before = this.click;
    this.keep({ ...click, asked, askedAt: Date.now(), first: click.first ?? asked }, this.seen);
    try {
      fs.renameSync(part, this.file(REQUEST_FILE));
    } catch (e) {
      this.keep(before, this.seen);
      throw e;
    }
  }

  private keep(click: Click | null, seen: unknown): void {
    replaceFile(this.file(CLICK_FILE), JSON.stringify({ click, seen }) + '\n', 0o600);
    this.click = click;
    this.seen = seen;
  }

  private file(name: string): string {
    return path.join(this.deps.configDir, name);
  }

  private result(): Result | null {
    const { state, from, to, failed, again, clickedAt, at } = readJson(this.file(RESULT_FILE));
    const clicked = typeof clickedAt === 'string' ? Date.parse(clickedAt) : NaN;
    if (typeof state !== 'string' || !STATES.includes(state) || !isVersion(to) || Number.isNaN(clicked)) return null;
    return { state, from: isVersion(from) ? from : null, to, failed: typeof failed === 'string' ? failed.slice(0, 1000) : '',
      again: again === true, clickedAt: clicked, at: typeof at === 'string' ? at : '' };
  }
}

/** One ending, also when the helper writes it twice. */
const keyOf = (r: Result) => [r.clickedAt, r.again, r.from, r.to, r.state].join(' ');

/** From one Version to another; `from` is null when the helper did not know it. */
type Move = { from: string | null; to: string };
/** A going back by hand, not an update. */
const byHand = (m: Move) => isNewer(m.from, m.to);
const higher = (m: Move) => (m.from !== null && byHand(m) ? m.from : m.to);

const nothingChanged = (m: Move) => (byHand(m)
  ? `Going back to ${m.to} didn't work. Codename: Kaiju still runs ${m.from}, with your settings.`
  : `The update to ${m.to} didn't work. Nothing was changed.`);
const goingBack = (m: Move) => (byHand(m)
  ? `Going back to ${m.to}: Codename: Kaiju will be back in about a minute.`
  : `The update to ${m.to} didn't work. Going back${m.from ? ` to ${m.from}` : ''}: Codename: Kaiju will be back in about a minute.`);

const retry = (m: Move): UpdateView['retry'] => ({ what: byHand(m) ? 'go-back' : 'update', to: m.to });

function ended(r: Result): { ok: boolean; words: string; failed: string; retry?: UpdateView['retry'] } {
  if (r.state === 'updated') return { ok: true, words: `Codename: Kaiju was updated to ${r.to}. Your settings are kept.`, failed: '' };
  if (r.state === 'went back' && byHand(r)) return { ok: true, words: `Codename: Kaiju went back to ${r.to}, with the settings from before the update to ${r.from}.`, failed: '' };
  const words = r.state === 'went back'
    ? `The update to ${r.to} didn't work, so Codename: Kaiju went back${r.from ? ` to ${r.from}` : ''}. Your settings are kept.`
    : nothingChanged(r);
  return { ok: false, words, failed: r.failed, retry: retry(r) };
}
