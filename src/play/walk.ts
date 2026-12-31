/**
 * The Play entry's Walk: one play's progress down a list, grabbing and checking Sources a few at a time from
 * the top until one is healthy, the list runs out, or the Walk stops. Pure: it takes events (a grab done or failed, a
 * check's verdict, a prepare done or failed, a stop) and returns decisions (grab, check, hand to the Backend, cancel,
 * settle, keep a library hit beside the played Source, mark dead). The adapter in playEntry.ts runs the
 * decisions against the NZB grab, the Play-time check and the Backend, and tells the Walk what they answered.
 *
 * Its rules, all here:
 * - At most `inFlight` Sources are walked at once (candidateCount); one that fails is replaced once, by the next
 *   Source of the list not remembered dead.
 * - Only a Source the check found healthy is handed to the Backend, one at a time: the first in list order that goes
 *   before every one still walked above it. Only the Source being played is prepared.
 * - A ready Source goes before one above it, ready or not, when it is its Gemini (gemini.ts), or when the NZB above has
 *   not come NZB_WAIT_MS after it was asked for (`slow`); else it waits. A maybe extra proof makes sure, at its check or
 *   (the name lookup at play, `madeSure`) before its grab, counts as sure from then on. A maybe waits for every sure
 *   Source, an unsure odd name for every other maybe too, and a remade show's yearless pack (`isListedLast`) for every Source that is not one, however slow.
 * - A clicked Source that is slow is waited for by its own press alone (`passBy`): from then on the Walk goes on as if
 *   it were not in the list, so another Source plays when it is ready first. It is not cancelled nor marked dead for it.
 * - A library hit (a Source the Backend already holds) plays without a grab. It waits by the same rule, but only for a
 *   Source still grabbed above it, not for one being checked or found healthy, and for any being prepared. Once one
 *   plays, the other library hits are kept beside it as backups. A Backend may give none (`findPrepared`).
 * - The limits on asking indexers are WalkLimits' (below), shared with a clicked list entry's own grab in the same showing (showing.ts): a Walk
 *   makes at most WALK_MAX_GRABS grabs (30), then ends as if the list had run out, and says so once; an indexer
 *   that refuses a grab (429, 5xx, 401/403, an error payload not 300, a network error, a timeout) is skipped for the
 *   rest of the Walk, said once: its other Sources are passed by unless a library hit, which needs no grab.
 *   (A dropped line is no refusal: the grab itself waits for it, src/indexers/lineDown.ts.)
 *   The grabs already under way when it refuses still reach it, so it is asked at most `inFlight` (candidateCount) times.
 * - Before a press an indexer gives so many downloads and no more (`hold`). One at its number is passed by, but it has
 *   not refused: a Release that only waits for it (`isHeld`) has not been tried and has not failed. So the backups are
 *   not asked while a sure one waits, nothing plays that goes after it (a maybe after a sure one, a Source clearly too
 *   short), and with nothing else to do the hunt ends `held`, which is no failure. A press lifts the number (`lift`),
 *   and a hunt still under way goes on with those Releases (`pressed`), in their list places: they are grabbed before a
 *   library hit that goes after them plays.
 * - A list still growing: when the list went out before a slower indexer answered, the Walk is `open` and its
 *   late Sources join it (`more`, put after what the Walk reached) until the list is whole (`closed`). A Release the
 *   Walk has no verdict on, as its indexers refused, their links were gone or an indexer's NZB had a hole, is grabbed
 *   again when a late copy joins it (`joined`), and one passed by because its indexers refused is entered then, in its
 *   list place. One the check blocked or could not judge is not. While open, a
 *   Walk whose Sources all failed waits instead of ending, and a healthy maybe is not handed to the Backend: a sure
 *   Source still to come goes first. A healthy maybe leaves its place in the Walk to a sure Source, never to another maybe, and an unsure odd name to
 *   either. The sure Sources entered are handed over before the maybes, the unsure odd names last, each in list order.
 * - The backups asked when every sure Source fails: when the title's backup indexers were not needed (`backups`),
 *   a Walk with no sure Source left (none walked, none still to reach) and none still to come asks them, one step
 *   of them each time while some are left (`askBackups`), and is open until their Sources have joined it (`more`, then `closed`), as a slower indexer's do.
 * - Each Source of the list is a Release: one grab, one check, one dead mark, whichever of its
 *   indexers' NZBs the grab fetched (releaseGrab.ts), but for a hole in that NZB (below).
 *   A Release is passed by for refusals only when every indexer that
 *   has it refused; one grab counts once against the 30, however many of its indexers it asked.
 * - A Source clearly too short goes last: its video, as the check read it, runs more than 5% under the title's
 *   length on TMDB (`length`: the film's, or the episode's own) and another Source the hunt checked runs more than 5%
 *   longer than it. It leaves its place in the hunt to the next Source and is handed over only when nothing else can
 *   play: never marked dead for it. Nothing waits for a length: a Source is judged on the lengths the hunt
 *   knows when it would be handed over, and plays at once when none known is more than 5% longer. A short Source left
 *   alone plays as any other does: the backup indexers are asked only once it has failed too.
 *   Copies within 5% of each other are the same cut and keep their order (TMDB's number may be wrong, or another
 *   cut's); a lone short Source plays; an unknown length, the Source's or TMDB's, never moves a Source down.
 * - A hole in one indexer's NZB is that Source's alone, marked dead before the Walk hears of it: the Release is
 *   grabbed again, in its place, when another indexer's Source of it is `left` (one grab more of the 30).
 * - Dead marks: a grab the indexer says is gone (404, other 4xx, error payload 300) or bad, a check that blocks a
 *   Source, or a prepare that fails for the Source's own reason, marks it dead; a refused grab, a check that cannot
 *   answer, or a Backend failure leaves it alive.
 * - After a check blocks a Release in this hunt (not a single indexer's NZB hole, a refused grab, a slow NZB, a check
 *   error, or a prepare failure), the next Source entered is the first untried one of a release that has not failed in
 *   this hunt. Re-uploads whose cleaned-up name matches (a trailing file extension aside) keep their relative order
 *   behind unfailed releases in the same tier (sure before maybe before unsure odd name, non-listedLast before
 *   listedLast) and are still tried if needed. Until a copy is blocked, the order is the list's.
 */

import { releaseNameKey } from '../addon/kaijuSearch.js';
import { capReleaseName } from '../parsers/metadataParsers.js';
import { VIDEO_EXTENSIONS } from '../utils/appLog.js';
import { shiftPlaces } from './lateSources.js';

const FILE_EXTENSIONS = new Set(VIDEO_EXTENSIONS.split('|'));

/** A release's cleaned-up name for grouping re-uploads in the Hunt: repeated trailing file extensions removed in linear
 *  time and capped to `MAX_RELEASE_NAME_LENGTH`, then normalized like Release matching (`releaseNameKey`). Other name
 *  endings stay as written so distinct releases never collapse. */
export const huntReleaseKey = (title: string): string => {
  const trimmed = title.trim();
  let end = trimmed.length;
  while (end > 0) {
    const dot = trimmed.lastIndexOf('.', end - 1);
    if (dot < 0 || !FILE_EXTENSIONS.has(trimmed.slice(dot + 1, end).toLowerCase())) break;
    end = dot;
  }
  return releaseNameKey(capReleaseName(trimmed.slice(0, end)));
};

/** How long a ready Source waits for a better one's NZB, from when that NZB was asked for (15 s,
 *  30 s being the NZB's own limit, nzbGrab.ts). */
export const NZB_WAIT_MS = 15_000;

/** About twice the deepest Walk measured (16 grabs, for one episode). */
export const WALK_MAX_GRABS = 30;

/** How far a video's length may fall short of the title's on TMDB, or of another Source's, before it is clearly
 *  short: 5% (30 of 31 good files measured were at most 0.7% short; the short one 7.94%). */
export const SHORT_BY = 0.05;

/**
 * The Walk's limits on asking indexers, one set per Walk, or per showing when a
 * clicked entry's own grab counts in them too (`limits`). Only a grab is limited: a
 * Source that needs none (a library hit, a Source remembered ready) is never held back by them.
 */
export class WalkLimits {
  private grabs = 0;
  private atCeiling = false;
  private readonly refusing = new Set<string>();
  /** The NZBs downloaded from each indexer, whether they came or not. */
  private readonly downloaded = new Map<string, number>();
  /** Before a press: the most NZBs downloaded from an indexer. */
  private most?: (indexer: string) => number;

  /** A new showing of the title: none made, no indexer refused. */
  renew(): void {
    this.grabs = 0;
    this.atCeiling = false;
    this.refusing.clear();
    this.downloaded.clear();
  }

  /** Nobody pressed yet: at most `most` downloads from each indexer (Infinity: no limit), until `lift`. */
  hold(most: (indexer: string) => number): void { this.most = most; }

  /** A press: every indexer may be asked again. What was downloaded still counts in the WALK_MAX_GRABS. */
  lift(): void { this.most = undefined; }

  /** Nobody pressed yet (`hold`). */
  get holds(): boolean { return this.most !== undefined; }

  /** The indexer gave all it may before a press: it is passed by until then. */
  isFull(indexer: string): boolean {
    return this.most !== undefined && (this.downloaded.get(indexer) ?? 0) >= this.most(indexer);
  }

  /** An NZB is asked of the indexer now. True when it is the last one before a press (say it once). */
  downloads(indexer: string): boolean {
    const wasFull = this.isFull(indexer);
    this.downloaded.set(indexer, (this.downloaded.get(indexer) ?? 0) + 1);
    return !wasFull && this.isFull(indexer);
  }

  /** The NZB just counted (`downloads`) was never asked of the indexer: it is no download. */
  notAsked(indexer: string): void {
    const count = this.downloaded.get(indexer) ?? 0;
    if (count > 0) this.downloaded.set(indexer, count - 1);
  }

  /** Grabs the Walk made. */
  get grabCount(): number { return this.grabs; }

  /** The Walk made its WALK_MAX_GRABS grabs: it ends as if the list had run out. */
  get stopped(): boolean { return this.atCeiling; }

  /**
   * Count the grab the Walk is about to make. 'ceiling' when it already made WALK_MAX_GRABS, the first time (say it
   * once), 'stopped' every time after: no grab then.
   */
  grab(): 'grab' | 'ceiling' | 'stopped' {
    if (this.atCeiling) return 'stopped';
    if (this.grabs >= WALK_MAX_GRABS) { this.atCeiling = true; return 'ceiling'; }
    this.grabs++;
    return 'grab';
  }

  /** The grab last counted asked no indexer, as each was at its number: it was no download. */
  giveBack(): void {
    if (this.grabs > 0) this.grabs--;
    this.atCeiling = false;
  }

  /** An indexer that refused a grab: its Sources are passed by for the rest of the Walk. */
  skips(indexer: string): boolean { return this.refusing.has(indexer); }

  /** The indexer refused a grab. True the first time (say it once). */
  refused(indexer: string): boolean {
    if (this.refusing.has(indexer)) return false;
    this.refusing.add(indexer);
    return true;
  }
}

export type WalkEvent =
  /** `refused`: the indexers that refused the grab before one of the Release's other Sources was fetched. */
  | { type: 'grabbed'; index: number; refused?: readonly string[] }
  /** `badSource`: every indexer says the link is gone, or its NZB is bad. `refused`: the indexers that refused.
   *  `linkGone`: every link was gone, each Source already marked dead on its own: a late copy may still play (`joined`).
   *  `left`: the indexers whose Sources of the Release are not dead: a copy that joined it during the grab is one.
   *  `held`: no indexer was asked, as the ones left are at their number of downloads before a press. */
  | { type: 'grabFailed'; index: number; badSource: boolean; refused: readonly string[]; linkGone?: boolean; left?: readonly string[]; held?: boolean }
  /** The Source's NZB was asked for NZB_WAIT_MS ago: a ready Source below it waits no longer. */
  | { type: 'slow'; index: number }
  /** The clicked Source is slow, and its own press waits on it: the hunt waits for it no longer, and plays another. */
  | { type: 'passBy'; index: number }
  /** `sure`: Search Flow's extra proof made a maybe sure: it is handed over as a sure Source, in its list place.
   *  `length`: its video's length in seconds as the check read it; absent when it could not be read.
   *  `left`: the check blocked this indexer's NZB alone, its Source already marked dead: the indexers whose
   *  Sources of the Release are not. */
  | { type: 'checked'; index: number; verdict: 'healthy' | 'blocked' | 'error'; episodeOnly?: boolean; sure?: boolean; length?: number; left?: readonly string[] }
  /** The name lookup at play gave an odd name for the title asked for, before its grab: it is sure from now on,
   *  handed over as a sure Source in its list place, a healthy maybe waiting for it. */
  | { type: 'madeSure'; index: number }
  | { type: 'prepared'; index: number; videoPath: string }
  /** `left`: the prepare asked for the NZB again and this indexer's link was gone, its Source already marked dead: the
   *  indexers whose Sources of the Release are not. */
  | { type: 'prepareFailed'; index: number; badSource: boolean; left?: readonly string[] }
  /** The prepare gave the Source back: its length, read after Unscramble (goesLast), is clearly too short. */
  | { type: 'tooShort'; index: number; length: number }
  /** Late Sources: `count` of them were put in the list at `at`, at or after the first Source not reached. */
  | { type: 'more'; at: number; count: number }
  /** A late copy of each of these Releases joined its Sources: grabbed again when no verdict on it is known
   *  (`ownFaults`), entered when the Walk had passed it by. All at once, so they go in list order. */
  | { type: 'joined'; indexes: readonly number[] }
  /** A press came, and lifted the indexers' number (`WalkLimits.lift`): the Releases that waited for it may be grabbed. */
  | { type: 'pressed' }
  /** The list is whole: no more Sources will come (the slower indexers', or the backups', have joined it). `backups`, after
   *  an ask of the backups: some are left to ask. */
  | { type: 'closed'; backups?: boolean }
  /** The hunt ends: nothing more is started, and the copy being prepared is cancelled. `finish` (the player left): that
   *  copy finishes instead, and settles the hunt for the next showing. */
  | { type: 'stop'; finish?: boolean };

/** `held`: before a press, the Releases left wait for indexers at their number of downloads. No failure. */
export type WalkEnd = 'ran-out' | 'ceiling' | 'stopped' | 'held';

export type WalkDecision =
  | { type: 'grab'; index: number }
  | { type: 'check'; index: number }
  /** `before`: the Sources above it that it goes before, and why. */
  | { type: 'prepare'; index: number; before?: { index: number; why: 'gemini' | 'slow' }[] }
  | { type: 'cancel'; index: number }
  /** A library hit waits: for a Source still grabbed above it, or for any being prepared. */
  | { type: 'park'; index: number }
  /** The Source to play: prepared by the Backend, or a library hit. */
  | { type: 'settle'; index: number; via: 'prepare' | 'library' }
  /** No Source to play: the list ran out, the Walk hit its grabs, it was stopped, or what is left waits for a press. */
  | { type: 'settleNone'; end: WalkEnd }
  /** An indexer refused a grab: its Sources are passed by for the rest of the Walk (logged once). */
  | { type: 'skipIndexer'; indexer: string }
  /** The Walk hit its grabs (logged once). */
  | { type: 'ceiling'; grabs: number }
  /** A library hit kept beside the played Source. */
  | { type: 'backup'; index: number }
  /** No sure Source is left: ask the backup indexers. Their Sources come as `more`, then `closed`. */
  | { type: 'askBackups' }
  /** A Source clearly too short goes last: its length, and the longer Source checked beside it. */
  | { type: 'last'; index: number; length: number; longer: { index: number; length: number } }
  /** A bad Source. `cause` says which mark: a gone grab, a blocked check (for this episode only, or the Source) or a prepare. */
  | { type: 'markDead'; index: number; cause: 'grab' | 'check' | 'check-episode' | 'prepare' };

export interface WalkOptions {
  /** Sources in the list, in list order. */
  size: number;
  /** Sources walked at once (candidateCount). */
  inFlight: number;
  /** A Source remembered dead: the Walk passes it by. Asked when the Walk reaches it. */
  isDead: (index: number) => boolean;
  /** A Release whose NZB is here or being downloaded already: its grab is not counted. Asked when the Walk reaches it. */
  grabIsFree?: (index: number) => boolean;
  /** A Release that could be grabbed but for its indexers' number of downloads before a press (heldBack, releaseGrab.ts).
   *  Asked again whenever the Walk looks for its next Source. */
  isHeld?: (index: number) => boolean;
  /** The indexers a Release has a Source on. */
  indexersOf: (index: number) => readonly string[];
  /** Cleaned-up release name (`huntReleaseKey`): re-uploads sharing it move behind unfailed releases after a blocked check. */
  releaseKey?: (index: number) => string;
  /** Library hits: list index -> the video path the Backend holds. */
  hits: ReadonlyMap<number, string>;
  /** More Sources may come: the Walk does not run out until `closed`. */
  open?: boolean;
  /** A maybe Source (Search Flow), read when the Walk reaches it: while the Walk is open it is not handed over. */
  isMaybe?: (index: number) => boolean;
  /** A maybe that is an odd name the name lookup left unsure: it goes after every other maybe. */
  isUnsureName?: (index: number) => boolean;
  /** The Source at `ready` is the Gemini of the one at `above` (gemini.ts): it plays without waiting for it. */
  isGemini?: (ready: number, above: number) => boolean;
  /** A season pack the remake filter lists last (`listedLast`): it goes before no Source that is not. */
  isListedLast?: (index: number) => boolean;
  /** Some of the title's backup indexers were not needed: asked when no sure Source is left. */
  backups?: boolean;
  /** The showing's limits, which a clicked entry's own grab counts in too. None: the Walk's own. */
  limits?: WalkLimits;
  /** The title's length on TMDB in seconds (a film's, or the episode's own): a Source clearly shorter goes last.
   *  None: no length check. */
  length?: number;
}

/** Where one Source of the Walk stands. */
export interface WalkMember {
  index: number;
  grab: 'none' | 'grabbing' | 'done' | 'failed';
  check: 'none' | 'checking' | 'healthy' | 'blocked' | 'error';
  prepare: 'idle' | 'preparing' | 'done' | 'failed' | 'cancelled';
  /** Its NZB was asked for NZB_WAIT_MS ago or more (`slow`). */
  slow?: boolean;
  /** The clicked Source, slow (`passBy`): no longer walked, though its check goes on, and a bad one is still marked dead. */
  aside?: boolean;
  /** A library hit: waiting (parked), played, kept as a backup, or passed by (same video, other container). */
  library?: 'parked' | 'played' | 'backup' | 'duplicate' | 'mismatch';
  /** It failed for no fault of the Release's: its indexers refused, their links were gone, or an indexer's NZB had a hole.
   *  `again`: another Source of it is left, or a late copy joined it, so it is grabbed again. */
  ownFaults?: boolean;
  again?: boolean;
  /** A maybe: read when the Walk reached it, dropped when the check proves it sure (it keeps its list place). */
  maybe?: boolean;
  /** Its video's length in seconds, as its check read it. */
  length?: number;
  /** Clearly too short: it goes last, handed over only when nothing else can play. */
  short?: boolean;
}

const ext = (videoPath: string): string => {
  const base = videoPath.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toUpperCase() : '';
};

export class Walk {
  private readonly members: WalkMember[] = [];
  private next = 0;
  /** Untried indices below `next`, in ascending list order: deferred behind unfailed releases, or passed by (a late copy
   *  on another indexer may still bring one in). */
  private readonly deferred: number[] = [];
  /** Cleaned-up release keys whose check blocked them in this hunt. */
  private readonly deadReleases = new Set<string>();
  private readonly limits: WalkLimits;
  private played: number | null = null;
  private ended: WalkEnd | null = null;
  /** The player left while a copy was being prepared: only that copy is still waited for. */
  private leaving = false;
  private size: number;
  private open: boolean;
  private backupsLeft: boolean;
  private readonly hits: Map<number, string>;

  constructor(private readonly opts: WalkOptions) {
    this.size = opts.size;
    this.limits = opts.limits ?? new WalkLimits();
    this.open = opts.open === true;
    this.backupsLeft = opts.backups === true;
    this.hits = new Map(opts.hits);
  }

  /** The first Source of the list the Walk has not reached: late Sources go at or after it. */
  get reached(): number { return this.next; }

  /** The first decisions: fill the Walk from the top of the list. */
  start(): WalkDecision[] {
    const out: WalkDecision[] = [];
    this.advance(out);
    return out;
  }

  on(event: WalkEvent): WalkDecision[] {
    const out: WalkDecision[] = [];
    if (this.ended === 'stopped') { this.markLate(event, out); return out; }
    if (event.type === 'stop') {
      if (event.finish && this.members.some(m => m.prepare === 'preparing')) { this.leaving = true; return out; }
      for (const m of this.members) {
        if (m.prepare === 'preparing') { m.prepare = 'cancelled'; out.push({ type: 'cancel', index: m.index }); }
      }
      if (this.played === null && this.ended === null) out.push({ type: 'settleNone', end: 'stopped' });
      this.ended = 'stopped';
      return out;
    }
    if (this.leaving && ['more', 'closed', 'joined', 'grabbed', 'madeSure'].includes(event.type)) return out;
    if (event.type === 'more' || event.type === 'closed') {
      if (event.type === 'more') this.insert(event.at, event.count);
      else {
        this.open = false;
        if (event.backups) this.backupsLeft = true;
      }
      this.advance(out);
      return out;
    }
    if (event.type === 'pressed') {
      this.advance(out);
      return out;
    }
    if (event.type === 'joined') {
      for (const m of this.members) if (event.indexes.includes(m.index) && m.ownFaults && this.finished(m)) m.again = true;
      this.advance(out); // one passed by until now: `pickNext` finds it
      return out;
    }
    const m = this.members.find(x => x.index === event.index);
    if (!m) return out;
    switch (event.type) {
      case 'grabbed':
        for (const indexer of event.refused ?? []) this.skipIndexer(indexer, out);
        m.grab = 'done';
        delete m.ownFaults;
        m.check = 'checking';
        out.push({ type: 'check', index: m.index });
        break;
      case 'grabFailed':
        m.grab = 'failed';
        if (event.held) this.limits.giveBack();
        for (const indexer of event.refused) this.skipIndexer(indexer, out);
        if (event.badSource && !event.linkGone) {
          delete m.ownFaults;
          out.push({ type: 'markDead', index: m.index, cause: 'grab' });
        } else {
          this.failedAlone(m, event.left ?? []); // refused, or its gone links are marked: no mark of the Release's
        }
        break;
      case 'slow':
        m.slow = true;
        break;
      case 'passBy':
        // One already handed over is as good as ready: the check made its video.
        if (m.prepare === 'idle') m.aside = true;
        break;
      case 'madeSure':
        delete m.maybe;
        break;
      case 'checked':
        m.check = event.verdict;
        if (event.length !== undefined) m.length = event.length;
        if (event.sure) delete m.maybe;
        if (event.left) {
          this.failedAlone(m, event.left);
        } else if (event.verdict === 'blocked') {
          const key = this.releaseKeyOf(m.index);
          if (key) this.deadReleases.add(key);
          out.push({ type: 'markDead', index: m.index, cause: event.episodeOnly ? 'check-episode' : 'check' });
        }
        break;
      case 'prepared':
        if (m.prepare !== 'preparing') break;
        m.prepare = 'done';
        this.settle(m, 'prepare', event.videoPath, out);
        break;
      case 'tooShort':
        if (m.prepare !== 'preparing') break;
        m.prepare = 'idle';
        m.length = event.length;
        break;
      case 'prepareFailed':
        if (m.prepare !== 'preparing') break;
        m.prepare = 'failed';
        if (event.left) this.failedAlone(m, event.left);
        else if (event.badSource) out.push({ type: 'markDead', index: m.index, cause: 'prepare' });
        break;
    }
    this.advance(out);
    return out;
  }

  /** A Source that fails for its own reason after the hunt was stopped is as bad as one that failed before. */
  private markLate(event: WalkEvent, out: WalkDecision[]): void {
    if (event.type === 'grabFailed' && event.badSource && !event.linkGone) out.push({ type: 'markDead', index: event.index, cause: 'grab' });
    if (event.type === 'checked' && event.verdict === 'blocked' && !event.left) out.push({ type: 'markDead', index: event.index, cause: event.episodeOnly ? 'check-episode' : 'check' });
    if (event.type === 'prepareFailed' && event.badSource && !event.left) out.push({ type: 'markDead', index: event.index, cause: 'prepare' });
  }

  /** It failed for no fault of the Release's: grabbed again when one of the indexers `left` has not refused. */
  private failedAlone(m: WalkMember, left: readonly string[]): void {
    m.ownFaults = true;
    if (left.some(i => !this.limits.skips(i))) m.again = true;
  }

  /** Nothing more will happen: the Walk settled or ended, and nothing it began is still under way. */
  get done(): boolean {
    if (this.ended === 'stopped') return true;
    if (this.played === null && this.ended === null) return false;
    if (this.leaving) return true; // the grabs and checks cut off as the player left give no answer
    return !this.members.some(m => m.grab === 'grabbing' || m.check === 'checking' || m.prepare === 'preparing');
  }

  /** Where each Source the Walk reached stands, in list order (for the summary). */
  snapshot(): readonly WalkMember[] { return this.members; }

  get grabCount(): number { return this.limits.grabCount; }

  /** Sources of the list above `index` the Walk skipped: it gave up on them (their grab failed, their check did not
   *  pass, the Backend refused them) or passed them by (remembered dead, every indexer that has them refused, deferred
   *  behind unfailed releases after a blocked check, or put last as clearly too short). A maybe it has not reached, or
   *  a healthy one it holds, is not skipped. */
  skippedAbove(index: number): number {
    let n = 0;
    for (let i = 0; i < index; i++) {
      const m = this.members.find(x => x.index === i);
      if (m ? (this.finished(m) && m.prepare !== 'cancelled') || m.short === true : i < this.next) n++;
    }
    return n;
  }

  /** Sources the Walk gave up on: no longer walked, and not because a stop cancelled their prepare, nor because they wait
   *  for a press (for the summary). */
  get failedCount(): number {
    return this.members.filter(m => this.finished(m) && m.prepare !== 'cancelled' && !this.waitsForPress(m)).length;
  }

  /** A member no longer walked: its grab failed, its check did not pass, its prepare failed, or its press alone waits on it. */
  private finished(m: WalkMember): boolean {
    return m.aside === true || m.grab === 'failed' || m.check === 'blocked' || m.check === 'error' || m.prepare === 'failed' || m.prepare === 'cancelled';
  }

  private settled(): boolean { return this.played !== null || this.ended !== null; }

  private advance(out: WalkDecision[]): void {
    if (this.settled()) return;
    if (this.leaving) {
      if (this.members.some(m => m.prepare === 'preparing')) return;
      this.ended = 'stopped';
      out.push({ type: 'settleNone', end: 'stopped' });
      return;
    }
    this.unpark(out);
    if (this.settled()) return;
    this.findShort(out);
    // Replace what finished, once each: the Walk keeps `inFlight` Sources going.
    while (this.room() && this.enter(out)) {
      if (this.settled()) return;
    }
    if (this.limits.stopped) this.unpark(out); // one that waited for a Source no grab is left for
    if (this.settled()) return;
    this.askBackups(out);
    this.handOver(out);
    if (this.settled()) return;
    if (this.open && !this.limits.stopped) return;
    if (this.members.every(m => this.finished(m)) && !this.canEnter()) this.ended = this.limits.stopped ? 'ceiling' : this.heldTier() < Infinity ? 'held' : 'ran-out';
    // What is found healthy, or held by the Backend, goes after a Release that waits for a press.
    else if (this.heldTier() < Infinity && this.members.every(m => this.finished(m) || this.isReady(m))) this.ended = 'held';
    if (this.ended) out.push({ type: 'settleNone', end: this.ended });
  }

  /** It could play now: found healthy and not handed over, or a library hit that waits. */
  private isReady(m: WalkMember): boolean {
    return m.library === 'parked' || (m.check === 'healthy' && m.prepare === 'idle');
  }

  /** A Release to grab again whose indexers are at their number: it waits for a press. */
  waitsForPress(m: WalkMember): boolean { return m.again === true && this.isHeld(m.index); }

  private isHeld(index: number): boolean {
    return this.limits.holds && this.opts.isHeld?.(index) === true && !this.hits.has(index) && !this.opts.isDead(index);
  }

  /** The first tier (`tierOf`) with a Release that waits for a press; Infinity when none does, or no grab is left. What
   *  comes after it in the hunt's order does not play before that press. */
  private heldTier(): number {
    if (!this.limits.holds || this.limits.stopped) return Infinity;
    let tier = Infinity;
    for (const m of this.members) if (this.waitsForPress(m)) tier = Math.min(tier, this.tierOfMember(m));
    for (const i of this.deferred) if (this.isHeld(i)) tier = Math.min(tier, this.tierOf(i));
    for (let i = this.next; i < this.size; i++) if (this.isHeld(i)) tier = Math.min(tier, this.tierOf(i));
    return tier;
  }

  /** No sure Source left and none to come: the next backups not asked yet are asked now, and the Walk
   *  is open until their Sources have joined it, a healthy maybe held meanwhile. Not past the Walk's grabs. */
  private askBackups(out: WalkDecision[]): void {
    if (!this.backupsLeft || this.open || this.limits.stopped || !this.noSureLeft()) return;
    this.backupsLeft = false;
    this.open = true;
    out.push({ type: 'askBackups' });
  }

  /** Every sure Source the Walk reached failed (a maybe its check proved sure counts as sure; a sure Release
   *  to be grabbed again has not), and none of the list's Sources it has not entered (deferred or unreached) is sure. One
   *  that waits for a press is still to come. */
  private noSureLeft(): boolean {
    if (this.members.some(m => !m.maybe && (!this.finished(m) || m.again))) return false;
    for (const i of this.deferred) if (!this.isOut(i) && !this.opts.isMaybe?.(i)) return false;
    for (let i = this.next; i < this.size; i++) if (!this.isOut(i) && !this.opts.isMaybe?.(i)) return false;
    return true;
  }

  /** Room for one more Source: fewer than `inFlight` walked, or a ready one that waits leaves its place to one of a
   *  group that goes before its own. */
  private room(): boolean {
    const walked = this.members.filter(m => !this.finished(m) && !m.short);
    if (walked.length < this.opts.inFlight) return true;
    const next = this.nextUp();
    if (next === null) return false;
    const group = typeof next === 'number' ? this.groupOf(next) : this.groupOfMember(next);
    const leaves = (m: WalkMember) => this.isReady(m) && this.groupOfMember(m) > group;
    return walked.filter(m => !leaves(m)).length < this.opts.inFlight;
  }

  private canEnter(): boolean {
    return !this.limits.stopped && this.nextUp() !== null;
  }

  /** The tier (`tierOf`) of what enters next; Infinity when nothing can. */
  private nextTier(): number {
    const next = this.limits.stopped ? null : this.nextUp();
    return next === null ? Infinity : typeof next === 'number' ? this.tierOf(next) : this.tierOfMember(next);
  }

  /** What enters next: a Release to grab again (it keeps its place), or the index of an untried one of a group before. */
  private nextUp(): WalkMember | number | null {
    let again: WalkMember | undefined;
    for (const m of this.members) if (m.again && !this.waitsForPress(m) && (!again || this.groupOfMember(m) < this.groupOfMember(again))) again = m;
    if (again && this.groupOfMember(again) === 0) return again;
    const next = this.pickNext();
    return again && (next === null || this.groupOfMember(again) <= this.groupOf(next)) ? again : next;
  }

  private releaseKeyOf(index: number): string {
    return this.opts.releaseKey?.(index) ?? '';
  }

  private isFailedRelease(index: number): boolean {
    const key = this.releaseKeyOf(index);
    return key !== '' && this.deadReleases.has(key);
  }

  /** The groups a hunt goes through in turn (`sureFirst`): 0 the sure Sources, 1 the maybes, 2 the unsure odd names. */
  private groupOf(index: number): number {
    if (!this.opts.isMaybe?.(index)) return 0;
    return this.opts.isUnsureName?.(index) ? 2 : 1;
  }

  /** The group of a Source the Walk reached: a maybe proved sure since is sure. */
  private groupOfMember(m: WalkMember): number {
    return m.maybe ? Math.max(1, this.groupOf(m.index)) : 0;
  }

  /** Priority tier: its group, and in it the ones not listed last before those that are. */
  private tierOf(index: number): number {
    return this.groupOf(index) * 2 + (this.opts.isListedLast?.(index) ? 1 : 0);
  }

  /** The tier of a Source the Walk reached: a maybe proved sure since is sure. */
  private tierOfMember(m: WalkMember): number {
    return this.groupOfMember(m) * 2 + (this.opts.isListedLast?.(m.index) ? 1 : 0);
  }

  /** Next untried index without mutating state. Until a check blocks a Release in this hunt, list order, one passed by
   *  that can be fetched now in its place, unless its group comes after the next one's;
   *  after that, within each tier, prefer unfailed releases over re-uploads of failed ones, keeping relative list order. */
  private pickNext(): number | null {
    if (this.deadReleases.size === 0) {
      let back: number | null = null;
      for (const i of this.deferred) if (!this.passedBy(i) && (back === null || this.groupOf(i) < this.groupOf(back))) back = i;
      if (back !== null && this.groupOf(back) === 0) return back;
      for (let i = this.next; i < this.size; i++) if (!this.passedBy(i)) return back !== null && this.groupOf(back) <= this.groupOf(i) ? back : i;
      return back;
    }
    let best: number | null = null;
    let bestTier = Infinity;
    let bestFailed = 2;
    const consider = (i: number): boolean => {
      if (this.passedBy(i)) return false;
      const tier = this.tierOf(i);
      const failed = this.isFailedRelease(i) ? 1 : 0;
      if (tier < bestTier || (tier === bestTier && failed < bestFailed)) {
        best = i;
        bestTier = tier;
        bestFailed = failed;
      }
      return bestTier === 0 && bestFailed === 0;
    };
    for (const i of this.deferred) if (consider(i)) return best;
    for (let i = this.next; i < this.size; i++) if (consider(i)) return best;
    return best;
  }

  /** Mark `index` as entered, recording the indices skipped or passed by below it in `deferred`. */
  private consumePicked(index: number): void {
    if (index < this.next) {
      const pos = this.deferred.indexOf(index);
      if (pos >= 0) this.deferred.splice(pos, 1);
      return;
    }
    this.reach(index);
    this.next = index + 1;
  }

  /** The Walk has come past every index below `index`: those it did not enter stay in `deferred`. */
  private reach(index: number): void {
    for (; this.next < index; this.next++) this.deferred.push(this.next);
  }

  /** Late Sources put in the list at `at` (never before the first Source not reached): the library hits after move. */
  private insert(at: number, count: number): void {
    if (at < this.next || at > this.size) throw new Error(`Walk: late Sources at ${at}, the Walk reached ${this.next} of ${this.size}`);
    if (count <= 0) return;
    shiftPlaces(this.hits, at, count);
    this.size += count;
  }

  /** A Release the Walk does not reach now: out of it, or waiting for a press. */
  private passedBy(index: number): boolean { return this.isOut(index) || this.isHeld(index); }

  /** Remembered dead, or not a library hit and every indexer that has it refused. */
  private isOut(index: number): boolean {
    const indexers = this.opts.indexersOf(index);
    return (!this.hits.has(index) && indexers.length > 0 && indexers.every(i => this.limits.skips(i))) || this.opts.isDead(index);
  }

  private skipIndexer(indexer: string, out: WalkDecision[]): void {
    if (this.limits.refused(indexer)) out.push({ type: 'skipIndexer', indexer });
  }

  /** Whether the limits allow the grab of a Release, which counts when it is a download. */
  private mayGrab(index: number): boolean {
    return this.opts.grabIsFree?.(index) === true || this.limits.grab() === 'grab';
  }

  /** Bring the next Source of the list into the Walk (`nextUp`): a Release to grab again (it keeps its place), or
   *  the next untried Source, keeping `members` in ascending list order. False when none can come: the
   *  list ran out or the grabs did. */
  private enter(out: WalkDecision[]): boolean {
    if (this.limits.stopped) return false;
    const next = this.nextUp();
    if (next === null) { this.reach(this.size); return false; }
    if (typeof next !== 'number') {
      const again = next;
      if (!this.mayGrab(again.index)) { out.push({ type: 'ceiling', grabs: this.limits.grabCount }); return false; }
      delete again.again;
      delete again.slow;
      delete again.aside;
      again.check = 'none';
      again.prepare = 'idle';
      again.grab = 'grabbing';
      out.push({ type: 'grab', index: again.index });
      return true;
    }
    const index = next;
    if (!this.hits.has(index) && !this.mayGrab(index)) {
      out.push({ type: 'ceiling', grabs: this.limits.grabCount });
      return false;
    }
    this.consumePicked(index);
    const m: WalkMember = { index, grab: 'none', check: 'none', prepare: 'idle', ...(this.opts.isMaybe?.(index) ? { maybe: true } : {}) };
    const at = this.members.findIndex(x => x.index > index);
    if (at < 0) this.members.push(m);
    else this.members.splice(at, 0, m);
    if (this.hits.has(index)) {
      m.library = 'parked';
      this.tryLibrary(m, out, true);
    } else {
      m.grab = 'grabbing';
      out.push({ type: 'grab', index });
    }
    return true;
  }

  /** Why a ready Source goes before `above`, or undefined: it waits. It is its Gemini, or the NZB above was asked
   *  for NZB_WAIT_MS ago and has not come. A maybe goes before no sure Source, an unsure odd name before no other maybe, a pack listed last
   *  before none that is not. */
  private goesBefore(ready: WalkMember, above: WalkMember): 'gemini' | 'slow' | undefined {
    if (this.groupOfMember(ready) > this.groupOfMember(above)) return undefined;
    if (this.opts.isListedLast?.(ready.index) && !this.opts.isListedLast(above.index)) return undefined;
    if (above.grab === 'grabbing' && above.slow) return 'slow';
    return this.opts.isGemini?.(ready.index, above.index) ? 'gemini' : undefined;
  }

  /** A library hit plays only once none is being prepared and it goes before every Source still grabbed above it; one
   *  above that is checked, or found healthy, does not hold it. One that goes after a Release that waits for a press waits too, and once the press came
   *  until that Release has entered. */
  private tryLibrary(m: WalkMember, out: WalkDecision[], entering: boolean): void {
    const blocked = this.tierOfMember(m) > Math.min(this.heldTier(), this.nextTier()) || this.members.some(x => x.prepare === 'preparing' || (x.index < m.index && x.grab === 'grabbing' && !this.goesBefore(m, x)));
    if (blocked) { if (entering) out.push({ type: 'park', index: m.index }); return; }
    this.settle(m, 'library', this.hits.get(m.index)!, out);
  }

  private unpark(out: WalkDecision[]): void {
    for (const m of this.members) {
      if (m.library !== 'parked') continue;
      this.tryLibrary(m, out, false);
      if (this.settled()) return;
    }
  }

  /** Hand the Backend the first healthy Source in list order, group by group (`groupOf`), that goes before every
   *  one still walked above it, ready or not, when none is being prepared. While the list is open a maybe waits (a sure
   *  one may still come). */
  private handOver(out: WalkDecision[]): void {
    if (this.members.some(m => m.prepare === 'preparing')) return;
    const heldTier = this.heldTier();
    const above: WalkMember[] = [];
    for (const m of [0, 1, 2].flatMap(group => this.members.filter(x => this.groupOfMember(x) === group))) {
      if (this.finished(m) || m.short) continue;
      if (m.maybe && this.open) return;
      const ready = m.check === 'healthy' && m.prepare === 'idle';
      if (ready && this.tierOfMember(m) > heldTier) continue; // a Release that goes before it waits for a press
      const before = ready ? above.flatMap(x => { const why = this.goesBefore(m, x); return why ? [{ index: x.index, why }] : []; }) : [];
      if (ready && before.length === above.length) {
        m.prepare = 'preparing';
        out.push({ type: 'prepare', index: m.index, ...(before.length > 0 ? { before } : {}) });
        return;
      }
      above.push(m);
    }
    // Nothing else can play: the first short Source, in list order, plays.
    if (above.length > 0 || this.moreToCome()) return;
    const last = this.members.find(m => m.short && !this.finished(m) && m.check === 'healthy' && m.prepare === 'idle');
    if (last) {
      last.prepare = 'preparing';
      out.push({ type: 'prepare', index: last.index });
    }
  }

  /**
   * Whether the Source at `index`, its video running `length` seconds, goes last: asked by the prepare once a
   * Scrambled RAR set's length is read after Unscramble. True when it is clearly too short beside the Sources the hunt
   * checked and another Source can still play: the prepare then gives it back (`tooShort`).
   */
  goesLast(index: number, length: number): boolean {
    const m = this.members.find(x => x.index === index);
    if (!m) return false;
    const measured = { ...m, length };
    if (!this.underTitle(measured) || !this.longerThan(measured)) return false;
    return this.members.some(x => x !== m && !x.short && !this.finished(x)) || this.moreToCome();
  }

  /** Another Source may still be tried: one to enter now, one that waits for a press, or a late one. */
  private moreToCome(): boolean {
    return this.canEnter() || this.heldTier() < Infinity || (this.open && !this.limits.stopped);
  }

  /** Its video runs more than SHORT_BY under the title's length on TMDB. */
  private underTitle(m: WalkMember): boolean {
    return this.opts.length !== undefined && m.length !== undefined && m.length < this.opts.length * (1 - SHORT_BY);
  }

  /** The longest Source the hunt checked that runs more than SHORT_BY longer than `m`, or undefined. */
  private longerThan(m: WalkMember): WalkMember | undefined {
    let longest: WalkMember | undefined;
    for (const x of this.members) {
      if (x === m || x.length === undefined || x.length <= m.length! * (1 + SHORT_BY)) continue;
      if (!longest || x.length > longest.length!) longest = x;
    }
    return longest;
  }

  /** Mark each healthy Source clearly too short, once its length and a longer one's are known: it goes last. */
  private findShort(out: WalkDecision[]): void {
    for (const m of this.members) {
      if (m.short || m.check !== 'healthy' || m.prepare !== 'idle' || !this.underTitle(m)) continue;
      const longer = this.longerThan(m);
      if (!longer) continue;
      m.short = true;
      out.push({ type: 'last', index: m.index, length: m.length!, longer: { index: longer.index, length: longer.length! } });
    }
  }

  /** The Source to play. The other library hits are kept beside it, unless they hold the same video or another container. */
  private settle(m: WalkMember, via: 'prepare' | 'library', videoPath: string, out: WalkDecision[]): void {
    this.played = m.index;
    if (via === 'library') m.library = 'played';
    out.push({ type: 'settle', index: m.index, via });
    const container = ext(videoPath);
    const held = new Set([videoPath]);
    for (const [index, path] of [...this.hits].sort((a, b) => a[0] - b[0])) {
      if (index === m.index) continue;
      const member = this.members.find(x => x.index === index);
      const hitExt = ext(path);
      const verdict = held.has(path) ? 'duplicate' : container && hitExt && hitExt !== container ? 'mismatch' : 'backup';
      if (member?.library === 'parked') member.library = verdict;
      if (verdict !== 'backup') continue;
      held.add(path);
      out.push({ type: 'backup', index });
    }
  }
}
