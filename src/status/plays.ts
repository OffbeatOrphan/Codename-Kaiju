/**
 * The plays the Status page shows: each press of a list entry or of Play, whether it
 * played and in how many seconds, or why it did not play.
 *
 * A play is one press: its first request to the play route and the self-redirects that keep the player waiting (they
 * carry a redirect count or a list position, so they join the press already open for the title). The play route says
 * when the video went out (`played`, beside its `played` step line) and when the press ended on the failure video
 * (`didNotPlay`). The reason a play did not play is read from the play step lines: the newest `play_failed` line of one
 * of the press's Sources, which says Codename: Kaiju's reason (stepTiming.logPlayFailed). Its seconds are title to video:
 * the list's own time, when this title's list was asked for before the press, plus press to video; the pause
 * between them is not counted.
 *
 * Setup's Poke the Beast is a showing too: it opens its press itself (`by: 'try-it'`, from the start of its search, its
 * time its own: no Player's list is counted) and ends it when its video arrives or its hunt ends without one.
 *
 * The plays are kept in config/plays.json (the newest MAX_KEPT), so Today survives a restart.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaceFile } from '../utils/replaceFile.js';
import { stripBracedPasswords } from '../utils/appLog.js';
import { withoutPassword } from '../backends/nzbPassword.js';
import { onStepLine, type ShowingBy } from '../utils/stepTiming.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYS_FILE = path.join(__dirname, '..', '..', 'config', 'plays.json');
const MAX_KEPT = 500;
export const RECENT_SHOWN = 8;
/** A list asked for longer ago than this before the press is another visit: its time is not this play's. */
const LIST_COUNTS_MS = 3 * 60 * 60_000;
/** A fresh request for a title that played this recently is a seek or a player's second request, not a new press. */
const SAME_PLAY_MS = 4 * 60 * 60_000;

export interface PlayRecord {
  /** When the press came (ISO). */
  at: string;
  /** The title as a viewer knows it ("Dune: Part Two (2024)", "The Bear, S03E02"), else the release name. */
  title: string;
  result: 'played' | 'failed';
  /** Title to video, for a play that played. */
  seconds?: number;
  /** What played: its release name and indexer. */
  release?: string;
  indexer?: string;
  /** How many of the press's Sources failed before it played or ended. */
  failedSources: number;
  /** Why it did not play, in Codename: Kaiju's words. */
  reason?: string;
  /** Whose showing it was when not a Player's: `try-it`, setup's Poke the Beast. */
  by?: ShowingBy;
  /** The install key of the Device profile whose link the press came through (the Status page shows its name). */
  profileKey?: string;
}

const cleanField = (s: string): string => withoutPassword(stripBracedPasswords(s));

function sanitizePlay(p: PlayRecord): PlayRecord {
  return {
    ...p,
    title: cleanField(p.title),
    ...(typeof p.release === 'string' ? { release: cleanField(p.release) } : {}),
    ...(typeof p.reason === 'string' ? { reason: cleanField(p.reason) } : {}),
  };
}

let plays: PlayRecord[] = load();

function load(): PlayRecord[] {
  try {
    const raw = JSON.parse(fs.readFileSync(PLAYS_FILE, 'utf8'));
    return Array.isArray(raw?.plays) ? raw.plays.map(sanitizePlay) : [];
  } catch {
    return [];
  }
}

function save(): void {
  try {
    fs.mkdirSync(path.dirname(PLAYS_FILE), { recursive: true });
    replaceFile(PLAYS_FILE, JSON.stringify({ plays }), 0o600);
  } catch (err) {
    console.warn(`⚠️  Could not save the plays for Status: ${(err as Error).message}`);
  }
}

function record(p: PlayRecord): PlayRecord {
  plays.push(p);
  if (plays.length > MAX_KEPT) plays = plays.slice(-MAX_KEPT);
  save();
  return p;
}

// What the step lines tell: when each title's list was asked for (by Stremio id) and each Source's failure.
const lists = new Map<string, { startedAt: number; ms: number }>();
const failures: { title: string; reason: string; at: number }[] = [];

onStepLine((rec) => {
  const at = Date.parse(String(rec.t)) || Date.now();
  if (rec.step === 'list' && typeof rec.ref === 'string') {
    lists.set(rec.ref, { startedAt: at - rec.ms, ms: rec.ms });
    if (lists.size > 200) lists.delete(lists.keys().next().value!);
  } else if (rec.step === 'play_failed' && typeof rec.title === 'string') {
    failures.push({ title: rec.title, reason: String(rec.reason ?? ''), at });
    if (failures.length > 500) failures.splice(0, failures.length - 500);
  }
});

/** The Stremio id a session key names ("<manifest>:<type>:<id>:<season>:<episode>" -> "tt1", "tt1:3:2" or "tmdb:1"). */
function stremioIdOf(sessionKey: string): string | undefined {
  const parts = sessionKey.split(':');
  const id = parts.slice(2, -2).join(':'), [season, episode] = parts.slice(-2);
  if (!id) return undefined;
  return season && episode ? `${id}:${season}:${episode}` : id;
}

export interface PressInfo {
  /** The press's title: Play's session key when it has one, else the clicked Source's link. */
  key: string;
  sessionKey?: string;
  title: string;
  /** Release names of the Sources this press may play: its reason is one of theirs. */
  releases: string[];
  /** The press's first request: no redirect count and no list position. */
  fresh: boolean;
  /** When the showing began, if before this request (Poke the Beast's: when it began its search). Its time then counts
   *  from it alone, never a list's asked before. */
  startedAt?: number;
  /** Whose showing it is when not a Player's (PlayRecord.by). */
  by?: ShowingBy;
  /** The install key the press came through (PlayRecord.profileKey). */
  profileKey?: string;
}

/** A press's end, recorded once: each returns the press's record (written into the history unless that was cleared since
 *  the press came), or undefined when the press had already ended. */
export interface Press {
  played(release: string, indexer?: string): PlayRecord | undefined;
  didNotPlay(): PlayRecord | undefined;
}

interface Open {
  info: PressInfo;
  startedAt: number;
  lastSeen: number;
  ended?: 'played' | 'failed';
  /** Clear history came while this press was still open: how it ends is not written into the history. */
  cleared?: boolean;
}

const open = new Map<string, Open>();

/** The press a request of the play route belongs to: the open one for its title, or a new one. One still open when the
 *  history was cleared is joined only by its own self-redirects: a fresh request after the clearing is a new press. */
export function pressOf(info: PressInfo): Press {
  const now = Date.now();
  let o = open.get(info.key);
  const continues = o && (!info.fresh || (o.ended === 'played' && now - o.lastSeen < SAME_PLAY_MS) || (!o.ended && !o.cleared && now - o.lastSeen < 60_000));
  if (!o || !continues) {
    o = { info, startedAt: info.startedAt ?? now, lastSeen: now };
    open.set(info.key, o);
    if (open.size > 200) open.delete(open.keys().next().value!);
  } else {
    o.lastSeen = now;
    // A later request may know more Sources (the list's group), never fewer.
    for (const r of info.releases) if (!o.info.releases.includes(r)) o.info.releases.push(r);
  }
  const press = o;
  const end = (p: PlayRecord) => {
    const clean = sanitizePlay(p);
    return press.cleared ? clean : record(clean);
  };
  const failedOf = () => failures.filter((f) => f.at >= press.startedAt - LIST_COUNTS_MS && press.info.releases.includes(f.title));
  return {
    played(release, indexer) {
      if (press.ended) return undefined;
      press.ended = 'played';
      const at = Date.now();
      const id = press.info.sessionKey ? stremioIdOf(press.info.sessionKey) : undefined;
      const list = id ? lists.get(id) : undefined;
      // A showing whose start is given (Poke the Beast's, from its own search) is timed from it alone: a Player's list is not its.
      const ownStart = press.info.startedAt !== undefined;
      const listMs = !ownStart && list && list.startedAt <= press.startedAt && press.startedAt - list.startedAt < LIST_COUNTS_MS ? list.ms : 0;
      const failed = failures.filter((f) => f.at >= press.startedAt && press.info.releases.includes(f.title));
      return end({
        at: new Date(press.startedAt).toISOString(), title: press.info.title, result: 'played',
        seconds: Math.round((listMs + at - press.startedAt) / 100) / 10, release, indexer, failedSources: failed.length,
        ...(press.info.by ? { by: press.info.by } : {}),
        ...(press.info.profileKey ? { profileKey: press.info.profileKey } : {}),
      });
    },
    didNotPlay() {
      if (press.ended) return undefined;
      press.ended = 'failed';
      const failed = failedOf();
      const newest = failed.at(-1);
      return end({
        at: new Date(press.startedAt).toISOString(), title: press.info.title, result: 'failed', failedSources: failed.length,
        reason: newest?.reason || 'No Source in the list could play',
        ...(press.info.by ? { by: press.info.by } : {}),
        ...(press.info.profileKey ? { profileKey: press.info.profileKey } : {}),
      });
    },
  };
}

/**
 * Clear history: empty the saved plays, on the disk first. A folder that cannot be written to throws and leaves the plays
 * as they were. Returns how many went. A film under way is not touched: its press stays, so a seek in it is no new play,
 * and one whose video is still to come stays out of the history however it ends.
 */
export function clearPlays(): number {
  const n = plays.length;
  fs.mkdirSync(path.dirname(PLAYS_FILE), { recursive: true });
  replaceFile(PLAYS_FILE, JSON.stringify({ plays: [] }), 0o600); // whole or not at all: a failed clear keeps the old plays
  plays = [];
  for (const o of open.values()) if (!o.ended) o.cleared = true;
  return n;
}

/** The newest plays, newest first. */
export function recentPlays(n = RECENT_SHOWN): PlayRecord[] {
  return plays.slice(-n).reverse();
}

export interface Today {
  plays: number;
  failed: number;
  /** Median title to video of today's plays that played, in seconds; null when none played. */
  medianSeconds: number | null;
}

/** Today's plays (since local midnight), those that did not play, and their median title to video. */
export function todayOf(now = new Date()): Today {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const today = plays.filter((p) => Date.parse(p.at) >= midnight);
  const secs = today.filter((p) => p.result === 'played' && typeof p.seconds === 'number').map((p) => p.seconds!).sort((a, b) => a - b);
  const mid = secs.length >> 1;
  const median = secs.length === 0 ? null : secs.length % 2 ? secs[mid] : Math.round(((secs[mid - 1] + secs[mid]) / 2) * 10) / 10;
  return { plays: today.length, failed: today.filter((p) => p.result === 'failed').length, medianSeconds: median };
}
