/**
 * Setup's Poke the Beast: a showing with no Player, as a press of Pulse Hunt would be. Codename: Kaiju
 * searches a well-known title by itself, as a Player's list would (the list's own rule), and hunts down that list
 * with Pulse Hunt's own hunt (`playEntryFromCandidates`, the same code, not a copy): a few Sources at a time, sure first,
 * the same 30 grabs and refusing-indexer skip; the first healthy Source is handed to the Yamata Reactor and Poke the Beast waits for its
 * video's first bytes, hunting on when the Yamata Reactor refuses one. Its dead and ready marks are kept as any showing's, the
 * Status page shows it and Search memory learns from it; its step lines are a showing's, marked `by: "try-it"`.
 *
 * Its words say only what it proved: the video arrived, in how many seconds, from which Source, and how many were
 * skipped. It fails only when Pulse Hunt would, with Pulse Hunt's words (the reason a Player's press records); a hunt that
 * ends in an error is said as one. Setup's only: its one caller is setup's route (routes/setup.ts); nothing in search or
 * showing calls it.
 */

import { config } from '../config/index.js';
import { findSources } from '../addon/index.js';
import { claimSession, getSessionHunt, getSessionPromise, playEntryFromCandidates, walkFoundNothing } from '../play/playEntry.js';
import { endPieceChecks } from '../play/pieceCheck.js';
import type { StreamData } from '../play/types.js';
import { pressOf } from '../status/plays.js';
import { showingPlayed } from '../play/streamHandler.js';
import { withStepMark, type ShowingBy } from '../utils/stepTiming.js';

/** The title Poke the Beast shows: a family film with long lists on every general indexer. */
export const TRY_TITLE = { type: 'movie' as const, imdbId: 'tt6718170', name: 'The Super Mario Bros. Movie', year: '2023' };
/** The title as Poke the Beast says it before the search names it: "The Super Mario Bros. Movie (2023)". */
const TRY_TITLE_SHOWN = `${TRY_TITLE.name} (${TRY_TITLE.year})`;

/** Poke the Beast's mark (ShowingBy): on its step lines and its Status page entry, and whose list its showing is in its session
 *  key, Poke the Beast's own, never a Player's manifest. */
const TRY_IT: ShowingBy = 'try-it';

/** The Slow showing's 60 s: a showing whose video comes later is slow, not failed. Past it the page says Poke the Beast is still waiting. */
export const SLOW_SHOWING_MS = 60_000;

export interface TryResult {
  /** The title searched, as shown: "The Super Mario Bros. Movie (2023)". */
  title: string;
  /** Sources in the list; not yet known while Poke the Beast is still waiting. */
  found?: number;
  /** True when the video arrived: Codename: Kaiju played the title. */
  ok: boolean;
  /** Past the Slow showing's 60 s with no video yet: ask again (GET) for the answer. */
  waiting?: boolean;
  /** The Source whose video arrived: its release name, indexer, and place in the list the Player gets (1 = the top); no
   *  place for a backup indexer's Source, asked once every sure Source failed, which that list does not hold. */
  played?: { title: string; indexer?: string; place?: number };
  /** Sources above it the hunt skipped: their grab failed, their Health check did not pass, the Yamata Reactor refused them, or
   *  the hunt passed them by (their indexer refused a grab, or it put them last as clearly too short). A maybe it
   *  played after is not skipped. */
  skipped?: number;
  /** Title to video, for a showing that played. */
  seconds?: number;
  /** Its video came past the Slow showing's 60 s. */
  slow?: boolean;
  message: string;
}

/** Poke the Beast's answer past the Slow showing's 60 s, while it still waits for the video. */
export function stillWaiting(): TryResult {
  const title = TRY_TITLE_SHOWN;
  return {
    title, ok: false, waiting: true,
    message: `Still waiting for the video of ${title} after ${SLOW_SHOWING_MS / 1000} s. If it arrives, Poke the Beast passes, as a slow showing.`,
  };
}

const sources = (n: number) => `${n} ${n === 1 ? 'Source' : 'Sources'}`; // one indexer's NZB is a Source
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

/** Poke the Beast, as setup's route runs it. */
export function tryIt(): Promise<TryResult> {
  return withStepMark(TRY_IT, showing);
}

async function showing(): Promise<TryResult> {
  if (config.survey) {
    return { title: TRY_TITLE_SHOWN, found: 0, ok: false, message: 'Survey is on, so Poke the Beast searched and downloaded nothing. Turn Survey off on the page with your indexers, then try again.' };
  }
  const startedAt = Date.now();
  let found: Awaited<ReturnType<typeof findSources>>;
  try {
    found = await findSources(TRY_TITLE.type, TRY_TITLE.imdbId, TRY_IT);
  } catch (e) {
    return { title: TRY_TITLE_SHOWN, found: 0, ok: false, message: `The search failed: ${(e as Error).message}. Check your indexer, then try again.` };
  }
  const title = found.title ? `${found.title}${found.year ? ` (${found.year})` : ''}` : TRY_TITLE_SHOWN;
  const n = found.sources.length;
  if (n === 0 && found.leftOut > 0) {
    return { title, found: 0, ok: false, message: `Your indexers have ${sources(found.leftOut)} of ${title}, but your answers in Set up your Biome say never to play ${found.leftOut === 1 ? 'it' : 'any of them'}. Change them, then try again.` };
  }
  if (n === 0) {
    return { title, found: 0, ok: false, message: `Your indexers found no Sources of ${title}. Check your indexer on Connect, then try again.` };
  }

  // A press of Pulse Hunt with no Player: its hunt starts here (no Ambush), and the press claims it, so no Player's
  // list request stops it before its video arrives. The Status page's showing began with Poke the Beast's search; each Poke the Beast
  // is a showing of its own, never a seek of the one before (its key is the run's).
  const { play, sources: list } = found;
  const press = pressOf({ key: `${play.sessionKey}@${startedAt}`, sessionKey: play.sessionKey, title, releases: list.map(c => c.title), fresh: true, startedAt, by: TRY_IT });
  playEntryFromCandidates(play, list, config.play!).catch(err => console.error('❌ Poke the Beast\'s hunt:', err));
  claimSession(play.sessionKey);
  const hunting = getSessionPromise(play.sessionKey);
  let video: StreamData;
  try {
    if (!hunting) throw new Error('its hunt did not start');
    video = await hunting;
    // Nobody plays this video, so its other pieces need no check.
    endPieceChecks(key => key === play.sessionKey);
  } catch (err) {
    const recorded = press.didNotPlay();
    // Pulse Hunt's words only where a Player's press shows the failure video: its Walk found nothing to play
    // (streamHandler.ts, `walkFoundNothing`). Any other end of the hunt is an error, said as one.
    if (!walkFoundNothing(err)) {
      return { title, found: n, ok: false, message: `Poke the Beast ended with an error: ${sentence((err as Error).message)} Try again.` };
    }
    const reason = recorded?.reason ?? 'No Source in the list could play';
    return { title, found: n, ok: false, message: `Found ${sources(n)}, but Codename: Kaiju could not play ${title}: ${sentence(reason)}` };
  }
  const hunt = getSessionHunt(play.sessionKey);
  const source = hunt?.source ?? list.find(c => c.title === video.sourceTitle) ?? { title: video.sourceTitle ?? '', indexerName: undefined };
  const recorded = showingPlayed(source, video.videoPath, press, play);
  // Its place by its link, not its name: two uploads of one release name are two Sources. A Release's Source can
  // be another indexer's copy. A hunt that did not say its Source is found by name.
  const at = hunt
    ? list.findIndex(c => c.nzbUrl === hunt.source.nzbUrl || c.sources?.some(s => s.nzbUrl === hunt.source.nzbUrl))
    : list.findIndex(c => c.title === source.title);
  const place = at >= 0 ? at + 1 : undefined;
  const skipped = hunt?.skipped ?? 0;
  const seconds = recorded?.seconds ?? Math.round((Date.now() - startedAt) / 100) / 10;
  const slow = seconds * 1000 > SLOW_SHOWING_MS;
  return {
    title, found: n, ok: true, played: { title: source.title, indexer: source.indexerName, place }, skipped, seconds, slow,
    message: `Codename: Kaiju played ${title}: video in ${Math.round(seconds)} s${slow ? ', a slow showing' : ''}, from ${place ? `the ${ordinal(place)} Source` : 'a backup indexer\'s Source'}`
      + `${skipped > 0 ? `; ${skipped} ${skipped === 1 ? 'was' : 'were'} skipped` : ''}.`,
  };
}
