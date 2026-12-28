/**
 * "Check now" on the Account page, Codename: Kaiju's side. A click leaves "look now <id>" in `look-request`, in
 * Codename: Kaiju's settings folder; the Kaiju Version Helper, outside Docker, looks for a newer Version at once and answers in
 * `look-answer.json`:
 *
 *   { "request": "<that id>", "found": "newer" | "none" | "failed", "version": "0.1.2" or null, "lookedAt": "<ISO time>" }
 *
 * What it found is in `newest-version.json` too (src/setup/newestVersion.ts), which a look that failed leaves as it was. A
 * helper from before 0.9.5 never opens the request: after WAIT_MS it is taken back, and the page says that nothing answered.
 * That a click starts at most one look a minute is held by the helper. The answer is data from outside Codename: Kaiju, so one
 * of another form counts as none.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ALIVE_FILE, isVersion, readJson } from './newestVersion.js';
import { replaceFile } from '../utils/replaceFile.js';

const REQUEST_FILE = 'look-request';
const ANSWER_FILE = 'look-answer.json';
const NEWEST_FILE = 'newest-version.json';
/** As old as a request may be for the helper to take it (installer/codename_kaiju.py, LOOK_REQUEST_AGE). */
const WAIT_MS = 90_000;
/** How long what came of a click is told: a page opened later says only when the helper last looked. */
const TOLD_MS = 10 * 60_000;

/** The page's word on looking for a newer Version. */
export interface LookView {
  /** When the helper last got an answer; null before the first. */
  lookedAt: string | null;
  /** What came of the last click; none once a later look, or ten minutes, went over it. */
  state?: 'looking' | 'newer' | 'none' | 'failed' | 'no answer';
  /** The newer Version's number ("newer"). */
  version?: string;
}

export class LookNow {
  /** `lastLook`: when the helper last got an answer, as it was at the click. */
  private click: { id: string; at: number; lastLook: number | null } | null = null;

  constructor(private readonly configDir: string) {}

  /** Leaves the request, unless one waits for its answer or there is no helper; throws when the settings folder cannot be written. */
  ask(): void {
    const now = this.view();
    if (!now || now.state === 'looking') return;
    const id = crypto.randomBytes(8).toString('hex');
    replaceFile(this.file(REQUEST_FILE), `look now ${id}\n`);
    this.click = { id, at: Date.now(), lastLook: timeOf(now.lookedAt) };
  }

  /** null without a helper: development and the tests' copies. */
  view(): LookView | null {
    const told = readJson(this.file(NEWEST_FILE)).lookedAt;
    const lookedAt = timeOf(told) === null ? null : (told as string);
    if (lookedAt === null && !fs.existsSync(this.file(ALIVE_FILE))) return null;
    return { lookedAt, ...this.outcome(timeOf(told)) };
  }

  private outcome(lastLook: number | null): Pick<LookView, 'state' | 'version'> {
    if (!this.click) return {};
    const { id, at, lastLook: before } = this.click;
    const age = Date.now() - at;
    if (age < 0 || age >= TOLD_MS) return {}; // under 0: a clock set back
    const { request, found, version, lookedAt } = readJson(this.file(ANSWER_FILE));
    const looked = timeOf(lookedAt);
    const answered = found === 'none' || found === 'failed' || (found === 'newer' && isVersion(version));
    if (request === id && looked !== null && answered) {
      // Only one since the click is a later look: after a clock set back, the last one before it can lie ahead.
      if (lastLook !== null && lastLook !== before && lastLook > looked) return {};
      return found === 'newer' ? { state: found, version: version as string } : { state: found };
    }
    if (age < WAIT_MS) return { state: 'looking' };
    try {
      fs.rmSync(this.file(REQUEST_FILE), { force: true });
    } catch { /* it stays: a helper throws an old one away */ }
    return { state: 'no answer' };
  }

  private file(name: string): string {
    return path.join(this.configDir, name);
  }
}

const timeOf = (at: unknown): number | null => {
  const time = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isNaN(time) ? null : time;
};
