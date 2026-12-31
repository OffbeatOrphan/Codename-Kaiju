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
import { getActiveBackend, type Backend } from '../backends/index.js';
import type { ReactorNow } from './streamMeter.js';

const RENEW_MS = 30_000;
/** How old the file may be, and how far dated ahead of the clock, to count: as the helper reads it (installer/codename_kaiju.py). */
const FRESH_MS = 120_000, AHEAD_MS = 60_000;

/** What the Backend knows of the videos that play (kaiju.ts): a big hole found while one plays marks it dead once its showing is over. */
interface PlayingBackend extends Backend {
  streamOpened?(videoPath: string): () => void;
  hasBigHole?(videoPath: string): boolean;
  preparedAgain?(videoPath: string): void;
  lengthOf?(videoPath: string): number | undefined;
  live?(): Promise<{ open: number; busy: number; copies?: { id: string; missing?: number }[] } | null>;
}

const playingBackend = (): PlayingBackend => getActiveBackend();

/** Whether a video was marked dead after its showing ended for a big hole: it is not played again. */
export function hasBigHole(videoPath: string): boolean {
  return playingBackend().hasBigHole?.(videoPath) ?? false;
}

/** A video was prepared again and its first byte served: an earlier showing's big hole holds it back no more. */
export function preparedAgain(videoPath: string): void {
  playingBackend().preparedAgain?.(videoPath);
}

/** A video's length in seconds, when the Backend read it. */
export function videoLength(videoPath: string): number | undefined {
  return playingBackend().lengthOf?.(videoPath);
}

/** What the Backend is doing now: its connections open and busy, and the pieces found missing of this video. */
export async function reactorNow(videoPath: string): Promise<ReactorNow | null> {
  const live = await playingBackend().live?.();
  if (!live) return null;
  const missing = live.copies?.find(c => c.id === videoPath)?.missing;
  return { open: live.open, busy: live.busy, ...(missing === undefined ? {} : { missing }) };
}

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
  if (videoPath) {
    openStreams.set(videoPath, (openStreams.get(videoPath) ?? 0) + 1);
    sentAt.delete(videoPath);
  }
  if (sending++ === 0) {
    renew();
    renewing = setInterval(renew, RENEW_MS);
    renewing.unref();
  }
  const endStream = videoPath ? playingBackend().streamOpened?.(videoPath) : undefined;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    endStream?.();
    if (videoPath) {
      const left = (openStreams.get(videoPath) ?? 0) - 1;
      if (left > 0) {
        openStreams.set(videoPath, left);
      } else {
        openStreams.delete(videoPath);
        const now = Date.now();
        sentAt.set(videoPath, now);
        pruneSentAt(now);
      }
    }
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

const RECENT_PLAY_MS = 5 * 60_000;
/** Open streams currently sending each videoPath. */
const openStreams = new Map<string, number>();
/** When each videoPath last finished its last open stream (ms). */
const sentAt = new Map<string, number>();

function pruneSentAt(now: number): void {
  for (const [key, at] of sentAt) if (now - at >= RECENT_PLAY_MS) sentAt.delete(key);
}

/** Whether this video plays: at least one stream is open for it, or its last stream closed a moment ago (a player asks for it in parts). */
export function playsNow(videoPath: string | undefined): boolean {
  if (videoPath === undefined) return false;
  if ((openStreams.get(videoPath) ?? 0) > 0) return true;
  const now = Date.now();
  pruneSentAt(now);
  const last = sentAt.get(videoPath);
  return last !== undefined && now - last < RECENT_PLAY_MS;
}

/** Whether this Codename: Kaiju is sending a video now: unlike the file, nothing of an earlier start counts. */
export function videoBeingSent(): boolean {
  return sending > 0;
}

/** Whether a video is playing: the file is there and fresh. One left over from a crash stops counting by itself. */
export function videoPlaying(): boolean {
  const st = fs.lstatSync(PLAYING_FILE, { throwIfNoEntry: false });
  const age = st?.isFile() ? Date.now() - st.mtimeMs : Infinity;
  return age >= -AHEAD_MS && age <= FRESH_MS;
}
