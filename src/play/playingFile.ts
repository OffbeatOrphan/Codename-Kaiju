/**
 * The "playing" file: `playing` in Codename: Kaiju's settings folder, there while any play's
 * video is being sent (the /v route, src/routes/play.ts), renewed every half minute, and removed when the last one
 * ends. On an installed computer the Installer's helper keeps the computer awake while it is fresh (installer/codename_kaiju.py),
 * and lets go once it is gone or more than about two minutes old, so an app that stops or breaks mid-video never
 * keeps the computer awake for long. The Updater's "a video is playing" reads the same fact. Only the file's
 * time counts; its text, the time it was last renewed, is for a person reading it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PLAYING_FILE } from '../config/index.js';
import { replaceFile } from '../utils/replaceFile.js';
import { streamOpened } from './gate.js';

const RENEW_MS = 30_000;
/** How old the file may be, and how far dated ahead of the clock, to count: as the helper reads it (installer/codename_kaiju.py). */
const FRESH_MS = 120_000, AHEAD_MS = 60_000;

let sending = 0;
let renewing: NodeJS.Timeout | undefined;
let warned = false;

function renew(): void {
  try {
    fs.mkdirSync(path.dirname(PLAYING_FILE), { recursive: true });
    replaceFile(PLAYING_FILE, new Date().toISOString() + '\n', 0o600);
  } catch (e) {
    if (!warned) console.warn(`⚠️ Could not write ${PLAYING_FILE}, which keeps an installed computer awake while a video plays: ${(e as Error).message}`);
    warned = true;
  }
}

/** A play's video began being sent: the file is there until every video being sent has ended. Returns its end, which
 *  counts once however often it is called. */
export function videoSending(videoPath?: string): () => void {
  if (sending++ === 0) {
    renew();
    renewing = setInterval(renew, RENEW_MS);
    renewing.unref();
  }
  const endGate = videoPath ? streamOpened(videoPath) : undefined;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    endGate?.();
    if (--sending > 0) return;
    clearInterval(renewing);
    renewing = undefined;
    try {
      fs.rmSync(PLAYING_FILE, { force: true });
    } catch (e) {
      console.warn(`⚠️ Could not remove ${PLAYING_FILE}: ${(e as Error).message}`);
    }
  };
}

/** Whether this Codename: Kaiju is sending a video now: unlike the file, nothing of an earlier start counts. */
export const videoBeingSent = (): boolean => sending > 0;

/** Whether a video is playing: the file is there and fresh. One left over from a crash stops counting by itself. */
export function videoPlaying(): boolean {
  const st = fs.lstatSync(PLAYING_FILE, { throwIfNoEntry: false });
  const age = st?.isFile() ? Date.now() - st.mtimeMs : Infinity;
  return age >= -AHEAD_MS && age <= FRESH_MS;
}
