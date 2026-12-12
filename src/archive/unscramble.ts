/**
 * Unscramble.
 *
 * A Scrambled RAR set is a RAR set whose parts are named only by numbers
 * (`<name>.NN` / `<name>.NNN`) in an order that need not match the real
 * volume order. Some Backends (AltMount v0.4.0) read the name numbers as
 * volume numbers and reject a complete Source. Unscramble reads the real RAR5
 * volume number from the first article of each part, using the health-check
 * providers under the health-check connection cap, and renames the parts to
 * `<name>.partNN.rar` in that order.
 *
 * Only file names inside NZB subjects change: the rest of the NZB text
 * (segments, article ids, sizes, other files, <head>) is kept byte for byte.
 * Unscramble never throws for a Source: anything it can't finish returns the
 * original NZB with a reason, and the Backend decides.
 *
 * At most one Unscramble reads first articles at a time, process-wide, first
 * come first served: several Sources can be prepared at once, and
 * sharing the connection cap made each one slower than its time limit.
 *
 * Its reads also find a part whose first article is missing, and the set is
 * then not uploaded: AltMount reads each volume's first article when it
 * imports, and a STAT cannot see one whose body is gone. The Play-time check
 * reads none of them but the one its header read takes (reading them all
 * cost every Scrambled RAR set's check up to 15 s). Every volume read is kept
 * 10 minutes, so a retry reads only what is left.
 */

import type * as net from 'net';
import type * as tls from 'tls';
import type { UsenetProvider } from '../types.js';
import { extractFilename } from '../health/fileClassifier.js';
import { NntpConnectionPool, DEFAULT_HEALTH_CHECK_CONNECTION_CAP } from '../health/nntpConnection.js';
import { downloadSegment, ArticleAnswerError } from './nntpSegmentDownloader.js';
import { readRar5VolumeNumber, parseRAR5 } from './rar5Parser.js';
import { videoLengthInArchive } from '../health/videoLength.js';

/** Why the NZB came back unchanged. */
export type UnscrambleReason =
  | 'not-scrambled'     // no Scrambled RAR set in the NZB, from names alone (no reads made; a 7z set too)
  | 'no-provider'       // no enabled health-check provider
  | 'missing-article'   // a part's first article is on no provider: each answered 430 or sent no data, asked twice, then once more after a pause on another connection
  | 'read-error'        // a first article couldn't be read (a connection error, or an answer other than 430)
  | 'not-rar5'          // a part isn't RAR5 (RAR4, a 7z set under a hash name, encrypted headers)
  | 'duplicate-volume'  // two parts claim the same volume number
  | 'volume-gap'        // the real volume numbers don't cover 0..N-1
  | 'timeout'           // the time limit ran out first
  | 'stopped';          // the caller stopped it (its Walk ended): reads cut off, connections closed

export interface UnscrambleResult {
  /** NZB text to upload: Unscrambled when `changed`, else the original. */
  nzb: string;
  changed: boolean;
  /** Set when unchanged. */
  reason?: UnscrambleReason;
  /** When a part's first article could not be read (missing-article, read-error, not-rar5): which part, the provider,
   *  and its answer or the error, e.g. `<hash>.19: news.example: 430 no such article`. On a timeout, the
   *  read still under way the longest: `<hash>.19: news.example: no answer in 14873 ms` (or `no connection in`, while
   *  it waited for one), and how many more were under way. */
  why?: string;
  /** Parts renamed when `changed`; else parts in number-named groups (0 when there is none). */
  parts: number;
  /** When `changed`: the file volume 0 holds first, from its first article: its name and, for a video whose
   *  first bytes give it, its length in seconds. Absent when that article gave neither. */
  first?: FirstFile;
  /** Time taken, in ms, the wait for the turn included. */
  ms: number;
  /** Part of `ms` spent waiting for the turn (0 when there was no wait). */
  waitMs: number;
}

export interface UnscrambleOptions {
  /** Most parallel reads (= connections). Default: the health-check connection cap default. */
  connections?: number;
  /**
   * Most time for the whole call, the wait for the turn included (the prepare
   * budget). No limit when unset. If it runs out while waiting, the original
   * comes back with reason `timeout` and nothing is read.
   */
  budgetMs?: number;
  /** Stops the call when it aborts, in the wait for the turn or mid-read: the original comes back with reason `stopped`. */
  stop?: AbortSignal;
}

/** The file a set's volume 0 holds first: its name, and its video's length in seconds when its first bytes give it. */
export interface FirstFile {
  name?: string;
  length?: number;
}

/** The first file of volume 0's first article (`data`), read with the article: nothing more is fetched. */
function firstFileOf(data: Buffer): FirstFile | undefined {
  let name: string | undefined;
  try { name = parseRAR5(data).files[0]?.name; } catch { name = undefined; }
  const length = videoLengthInArchive(data);
  return name !== undefined || length !== undefined ? { ...(name !== undefined ? { name } : {}), ...(length !== undefined ? { length } : {}) } : undefined;
}

/** A number-named file's name and the message id of its first article (its lowest-numbered segment). */
interface NamedFirst {
  name: string;
  firstArticleId: string;
}

interface Part extends NamedFirst {
  /** Index range of the subject attribute value in the NZB text. */
  subjectStart: number;
  subjectEnd: number;
  /** Raw (XML-escaped) subject attribute value. */
  rawSubject: string;
}

interface ScrambledSet<P extends NamedFirst = Part> {
  base: string;
  parts: P[];
}

/** Most time one Unscramble may read, from the start of its turn; the prepare budget still caps it. */
export const UNSCRAMBLE_TIME_LIMIT_MS = 15000;

/**
 * How long Unscramble waits, after a provider answered a first article 430 (or no data) twice, before it asks once more
 * on another connection. A news server's 430 can last a moment (430 twice back to back,
 * then every read intact later). The new connection is opened during the pause, so a really missing article
 * costs the pause, or the connection's opening when that takes longer, and one more ask.
 */
export const MISSING_ASK_AGAIN_PAUSE_MS = 1000;

type ReadFailure = 'missing-article' | 'read-error' | 'not-rar5';

/** Why a first article gave no volume: the failure, and the news server's answer or the error. */
interface ReadFailed {
  failure: ReadFailure;
  why: string;
}

const NUMBER_NAMED = /^(.+)\.(\d{2,3})$/;
/** A 7z set's parts (`<name>.7z.001` ...): named as 7z, not by numbers alone, so never read. */
const SEVEN_ZIP_BASE = /\.7z$/i;

/**
 * Unscramble the NZB's Scrambled RAR set(s). Waits for its turn first;
 * `timeLimitMs` counts from the start of the turn, capped by what is left of
 * `opts.budgetMs`. On timeout or a stop (`opts.stop`) reads stop, connections
 * close and the original comes back.
 */
export async function unscrambleNzb(
  nzb: string,
  providers: UsenetProvider[],
  timeLimitMs: number,
  opts: UnscrambleOptions = {},
): Promise<UnscrambleResult> {
  const started = Date.now();
  let waitMs = 0;
  const done = (r: Omit<UnscrambleResult, 'ms' | 'waitMs'>): UnscrambleResult => ({ ...r, ms: Date.now() - started, waitMs });

  const sets = findScrambledSets(nzb);
  const parts = sets.reduce((n, s) => n + s.parts.length, 0);
  if (parts === 0) return done({ nzb, changed: false, reason: 'not-scrambled', parts });

  const ordered = [
    ...providers.filter(p => p.enabled && p.type === 'pool'),
    ...providers.filter(p => p.enabled && p.type !== 'pool'),
  ];
  if (ordered.length === 0) return done({ nzb, changed: false, reason: 'no-provider', parts });

  const { stop } = opts;
  if (stop?.aborted) return done({ nzb, changed: false, reason: 'stopped', parts });
  let onStop = () => {};
  const stopped = new Promise<'stopped'>(resolve => { onStop = () => resolve('stopped'); });
  stop?.addEventListener('abort', onStop, { once: true });
  try {
    const asked = Date.now();
    const turn = takeTurn(opts.budgetMs === undefined ? undefined : opts.budgetMs - (asked - started));
    const release = await Promise.race([turn, stopped]);
    waitMs = Date.now() - asked;
    if (release === 'stopped') {
      // The turn may still come: it is ended at once, so the next Unscramble is not kept waiting.
      void turn.then(end => end?.());
      return done({ nzb, changed: false, reason: 'stopped', parts });
    }
    if (!release) return done({ nzb, changed: false, reason: 'timeout', parts });
    const limitMs = opts.budgetMs === undefined ? timeLimitMs : Math.min(timeLimitMs, opts.budgetMs - (Date.now() - started));
    const reader = new FirstArticleReader(ordered, opts.connections ?? DEFAULT_HEALTH_CHECK_CONNECTION_CAP);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), Math.max(0, limitMs)); });
    try {
      // Each number-named group is decided on its own: a non-RAR split next to
      // a Scrambled RAR set stays as it is, and the RAR set is still renamed.
      const renames = new Map<Part, string>();
      let first: SetFailed | undefined;
      let firstFile: FirstFile | undefined;
      for (const set of sets) {
        const outcome = await Promise.race([unscrambleSet(set, reader), timedOut, stopped]);
        if (outcome === 'timeout') {
          // The read still under way the longest is named: a provider that stopped answering, or one that gave no
          // connection.
          const why = reader.timeoutWhy();
          return done({ nzb, changed: false, reason: outcome, ...(why ? { why } : {}), parts });
        }
        if (outcome === 'stopped') return done({ nzb, changed: false, reason: outcome, parts });
        if ('renames' in outcome) {
          for (const [part, name] of outcome.renames) renames.set(part, name);
          firstFile ??= recallFirstFile(outcome.volumeZero.firstArticleId);
        } else first ??= outcome;
      }
      if (renames.size === 0) return done({ nzb, changed: false, reason: first?.reason, ...(first?.why ? { why: first.why } : {}), parts });
      return done({ nzb: applyRenames(nzb, renames), changed: true, parts: renames.size, ...(firstFile ? { first: firstFile } : {}) });
    } finally {
      clearTimeout(timer);
      reader.stop();
      release();
    }
  } finally {
    stop?.removeEventListener('abort', onStop);
  }
}

/** Unscrambles waiting for their turn, oldest first. */
const waiting: Array<() => void> = [];
let turnTaken = false;

/**
 * Wait for this Unscramble's turn to read first articles (one at a time,
 * process-wide, first come first served). Resolves with the function that ends
 * the turn, or null when `maxWaitMs` runs out first (no limit when unset).
 */
function takeTurn(maxWaitMs?: number): Promise<(() => void) | null> {
  let ended = false;
  const endTurn = () => {
    if (ended) return;
    ended = true;
    const next = waiting.shift();
    if (next) next(); else turnTaken = false;
  };
  if (!turnTaken) {
    turnTaken = true;
    return Promise.resolve(endTurn);
  }
  return new Promise(resolve => {
    let timer: NodeJS.Timeout | undefined;
    const start = () => { clearTimeout(timer); resolve(endTurn); };
    waiting.push(start);
    if (maxWaitMs !== undefined) {
      timer = setTimeout(() => {
        const at = waiting.indexOf(start);
        if (at >= 0) waiting.splice(at, 1);
        resolve(null);
      }, Math.max(0, maxWaitMs));
    }
  });
}

/** Why one set stays as it is: the reason, and for a read that failed, which and how. */
interface SetFailed {
  reason: UnscrambleReason;
  why?: string;
}

/**
 * New part names for one set, or why it stays as it is. Renamed only when
 * every part was read, every part is RAR5, and the volume numbers are unique
 * and cover 0..N-1.
 */
async function unscrambleSet(set: ScrambledSet, reader: FirstArticleReader): Promise<{ renames: Map<Part, string>; volumeZero: Part } | SetFailed> {
  const read = await reader.readAll(set.parts);
  if (!(read instanceof Map)) return { reason: read.failure, why: read.why };
  const volumes = set.parts.map(p => read.get(p)!);
  if (new Set(volumes).size !== volumes.length) return { reason: 'duplicate-volume' };
  if (volumes.some(v => v < 0 || v >= volumes.length)) return { reason: 'volume-gap' };
  const width = Math.max(2, String(set.parts.length).length);
  const renames = new Map(set.parts.map((p, i) => [p, `${set.base}.part${String(volumes[i] + 1).padStart(width, '0')}.rar`]));
  return { renames, volumeZero: set.parts[volumes.indexOf(0)] };
}

/** Number-named files of the NZB text grouped by base name (a 7z set's parts left out); groups of at least two parts. */
function findScrambledSets(nzb: string): ScrambledSet[] {
  const files: Part[] = [];
  const fileRe = /<file\b[^>]*?\bsubject\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/file>/dg;
  for (const m of nzb.matchAll(fileRe)) {
    const rawSubject = m[1];
    const first = firstSegment(m[2]);
    if (!first) continue;
    const [subjectStart, subjectEnd] = m.indices![1];
    files.push({ subjectStart, subjectEnd, rawSubject, name: extractFilename(xmlUnescape(rawSubject)).trim(), firstArticleId: first });
  }
  return numberNamedSets(files);
}

/** Files named only by a number (`<name>.NN`, `<name>.NNN`) grouped by base name, a 7z set's parts left out; groups
 *  of at least two parts, each in the order given. */
function numberNamedSets<P extends NamedFirst>(files: P[]): ScrambledSet<P>[] {
  const groups = new Map<string, P[]>();
  for (const file of files) {
    const numbered = NUMBER_NAMED.exec(file.name);
    if (!numbered || SEVEN_ZIP_BASE.test(numbered[1])) continue;
    groups.set(numbered[1], [...(groups.get(numbered[1]) ?? []), file]);
  }
  return [...groups].filter(([, list]) => list.length >= 2).map(([base, parts]) => ({ base, parts }));
}

/** A message id as an NZB lists it, the way it is asked for and remembered: no spaces, no angle brackets. */
function articleKey(id: string): string {
  return id.trim().replace(/^<|>$/g, '');
}

/**
 * The volume of a first article read (by an Unscramble, or by the Play-time check's header read), kept as long as the
 * check's NZB is (nzbContentCache, 10 minutes): a read-error's retry, or another prepare of the same Source, reads only
 * what is left. An article never changes; the time limit is for one taken down since.
 */
const VOLUME_MEMORY_MS = 10 * 60 * 1000;
const VOLUME_MEMORY_MOST = 20000;
const volumesRead = new Map<string, { volume: number; at: number; first?: FirstFile }>();

function recallVolume(messageId: string): number | undefined {
  const kept = volumesRead.get(messageId);
  if (kept && Date.now() - kept.at <= VOLUME_MEMORY_MS) return kept.volume;
  if (kept) volumesRead.delete(messageId);
  return undefined;
}

/** Volume 0's first file, as its first article gave it when read. */
function recallFirstFile(messageId: string): FirstFile | undefined {
  return recallVolume(messageId) === 0 ? volumesRead.get(messageId)?.first : undefined;
}

/** A first article's volume, and for volume 0 its first file (its bytes, `data`, read for the volume). */
function rememberVolume(messageId: string, volume: number, data?: Buffer): void {
  volumesRead.delete(messageId);
  const first = volume === 0 && data ? firstFileOf(data) : undefined;
  volumesRead.set(messageId, { volume, at: Date.now(), ...(first ? { first } : {}) });
  if (volumesRead.size > VOLUME_MEMORY_MOST) volumesRead.delete(volumesRead.keys().next().value!);
}

/**
 * The Play-time check read this first article already, for the archive header: when it is a RAR5 volume, its
 * volume serves Unscramble's read after it, so that part's first article is not read twice. The check reads no other
 * part's first article.
 */
export function noteFirstArticle(messageId: string, data: Buffer): void {
  const volume = readRar5VolumeNumber(data);
  if (volume !== null) rememberVolume(articleKey(messageId), volume, data);
}

/** Message id of the lowest-numbered segment in a <file> body. */
function firstSegment(fileBody: string): string | null {
  let best: { n: number; id: string } | null = null;
  for (const s of fileBody.matchAll(/<segment\b([^>]*)>([^<]*)<\/segment>/g)) {
    const n = parseInt(/\bnumber\s*=\s*"(\d+)"/.exec(s[1])?.[1] ?? '', 10);
    const id = xmlUnescape(s[2].trim()).replace(/^<|>$/g, '');
    if (!id || !Number.isFinite(n)) continue;
    if (!best || n < best.n) best = { n, id };
  }
  return best?.id ?? null;
}

/** Swap each part's file name inside its subject; nothing else in the text moves. */
function applyRenames(nzb: string, renames: Map<Part, string>): string {
  const edits = [...renames].sort(([a], [b]) => b.subjectStart - a.subjectStart);
  let out = nzb;
  for (const [part, newName] of edits) {
    const oldEscaped = xmlEscape(part.name);
    const at = part.rawSubject.indexOf(oldEscaped);
    const subject = at >= 0
      ? part.rawSubject.slice(0, at) + xmlEscape(newName) + part.rawSubject.slice(at + oldEscaped.length)
      : xmlEscape(xmlUnescape(part.rawSubject).replace(part.name, newName));
    out = out.slice(0, part.subjectStart) + subject + out.slice(part.subjectEnd);
  }
  return out;
}

/** A first article's bytes, or why its provider says it is missing (ask). */
type Answer = { data: Buffer } | { missing: string };

/**
 * BODY of one article on `socket`, asked up to `times` times while the server says it is missing (430) or sends it with
 * no data (AltMount's "First segment has no data": no volume header to read): a news server's backends can disagree for
 * a moment (AltMount asks a 430 twice too). Its bytes, or why it is missing (the last answer). Any other failure
 * throws (an ArticleAnswerError when the server answered).
 */
async function ask(socket: net.Socket | tls.TLSSocket, messageId: string, times: number): Promise<Answer> {
  let why = '';
  for (let asked = 0; asked < times; asked++) {
    try {
      const data = await downloadSegment(socket, messageId);
      if (data.length > 0) return { data };
      why = 'no data';
    } catch (err) {
      if (!(err instanceof ArticleAnswerError) || !err.missing) throw err;
      why = err.answer;
    }
  }
  return { missing: why };
}

export function xmlUnescape(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    return String.fromCodePoint(k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
  });
}

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** One reader's connection, kept from part to part: the provider it is to, and its socket. */
interface Held {
  provider?: UsenetProvider;
  socket?: net.Socket | tls.TLSSocket;
}

/** A read under way: the part, the provider, whether it waits for a connection or for the answer, and since when. */
interface UnderWay {
  part: string;
  provider: string;
  waits: 'connection' | 'answer';
  since: number;
}

/**
 * Reads first articles in parallel (at most `connections` at once), trying
 * providers in order for each part. Every connection goes through the
 * health-check connection cap, on the reader's own pool; each reader keeps its
 * connection from part to part. A volume read in the last 10 minutes is not
 * read again. `stop()` ends all reads and closes the sockets it holds.
 */
class FirstArticleReader {
  private pool = new NntpConnectionPool();
  private inFlight = new Set<net.Socket | tls.TLSSocket>();
  /** Ends of the pauses under way, cut short by `stop()`. */
  private pauses = new Set<() => void>();
  /** The reads under way, by the reader (its held connection) that makes each. */
  private reading = new Map<Held, UnderWay>();
  private stopped = false;

  constructor(private providers: UsenetProvider[], private connections: number) {}

  /**
   * Volume per part, or why a part couldn't be read (its `why` names the part). A fact about the post (a missing
   * article, a part that isn't RAR5) is the answer at once: the reads under way are not waited for (`stop()` cuts
   * them off), since waiting cost their time and, past the time limit, the fact itself. After a read-error no new part
   * is read, but the reads under way finish, and a fact among them is the answer rather than the read-error, which says
   * nothing about the post.
   */
  async readAll<P extends NamedFirst>(parts: P[]): Promise<Map<P, number> | ReadFailed> {
    const result = new Map<P, number>();
    let fact: ReadFailed | null = null;
    let readError: ReadFailed | null = null;
    let factFound: (failed: ReadFailed) => void = () => {};
    const factAnswer = new Promise<ReadFailed>(resolve => { factFound = resolve; });
    let next = 0;
    const worker = async () => {
      // The reader's connection, kept from part to part: given back between parts, a connection is closed
      // whenever anyone waits for one (the Walk's checks, or this Unscramble's other readers), and each part's read then
      // opened a new one and logged in again.
      const held: Held = {};
      try {
        while (!this.stopped && fact === null && readError === null && next < parts.length) {
          const part = parts[next++];
          const outcome = await this.readVolume(part, held);
          if (typeof outcome === 'number') { result.set(part, outcome); continue; }
          const failed = { failure: outcome.failure, why: `${part.name}: ${outcome.why}` };
          if (failed.failure === 'read-error') readError ??= failed;
          else if (fact === null) { fact = failed; factFound(failed); }
        }
      } finally {
        this.giveBack(held);
      }
    };
    const workers = Math.max(1, Math.min(parts.length, Math.floor(this.connections) || 1));
    const allRead = Promise.all(Array.from({ length: workers }, worker)).then(() => fact ?? readError ?? result);
    return Promise.race([allRead, factAnswer]);
  }

  /**
   * One first article's RAR5 volume number (a volume read in the last 10 minutes is not read again), each provider
   * asked in turn. Missing only when every provider said so, a 430 or no data, asked twice back to back and then
   * once more after a pause on another connection (a 430 can last a moment). A provider whose read failed (a
   * connection error, or an answer other than 430) makes it a read-error, since that provider may still hold it. Read
   * on the reader's `held` connection to each provider.
   */
  private async readVolume(part: NamedFirst, held: Held): Promise<number | ReadFailed> {
    const messageId = part.firstArticleId;
    const known = recallVolume(messageId);
    if (known !== undefined) return known;
    try {
      return await this.askProviders(part.name, messageId, held);
    } finally {
      this.reading.delete(held);
    }
  }

  /** The read under way for so long, by which reader: it waits for a connection, then for the answer. */
  private noteUnderWay(held: Held, part: string, provider: UsenetProvider, waits: UnderWay['waits']): void {
    this.reading.set(held, { part, provider: provider.name, waits, since: Date.now() });
  }

  /**
   * The read under way the longest, for a timeout's `why`: `<part>: <provider>: no answer in <ms> ms` (or `no
   * connection in`), and how many more were under way. Undefined when none is.
   */
  timeoutWhy(): string | undefined {
    const reads = [...this.reading.values()].sort((a, b) => a.since - b.since);
    if (reads.length === 0) return undefined;
    const [r] = reads;
    const more = reads.length > 1 ? `, ${reads.length - 1} more read${reads.length > 2 ? 's' : ''} under way` : '';
    return `${r.part}: ${r.provider}: no ${r.waits} in ${Date.now() - r.since} ms${more}`;
  }

  /** readVolume's reads, provider by provider (see there); each step under way noted for a timeout's `why`. */
  private async askProviders(name: string, messageId: string, held: Held): Promise<number | ReadFailed> {
    const stopped: ReadFailed = { failure: 'read-error', why: 'stopped' };
    let missing: string | null = null;
    let failed: string | null = null;
    for (const provider of this.providers) {
      if (this.stopped) return stopped;
      try {
        const twice = await this.askOn(held, name, provider, messageId, 2, () => this.connectionTo(provider, held));
        if (twice === 'stopped') return stopped;
        const got = 'missing' in twice ? await this.askAgain(held, name, provider, messageId, twice) : twice;
        if (got === 'stopped') return stopped;
        if ('missing' in got) { missing = `${provider.name}: ${got.missing}`; continue; }
        const volume = readRar5VolumeNumber(got.data);
        if (volume === null) return { failure: 'not-rar5', why: 'not a RAR5 volume' };
        rememberVolume(messageId, volume, got.data);
        return volume;
      } catch (err) {
        this.closeUnlessAnswered(held, err);
        failed = `${provider.name}: ${err instanceof ArticleAnswerError ? err.answer : (err as Error).message}`;
      }
    }
    if (failed !== null || missing === null) return { failure: 'read-error', why: failed ?? 'no provider asked' };
    return { failure: 'missing-article', why: missing };
  }

  /**
   * Ask `provider` for the article `times` times on the connection `connect` gives the reader (ask), each step noted
   * as under way. 'stopped' when the reader was stopped meanwhile.
   */
  private async askOn(
    held: Held, name: string, provider: UsenetProvider, messageId: string, times: number,
    connect: () => Promise<net.Socket | tls.TLSSocket>,
  ): Promise<Answer | 'stopped'> {
    this.noteUnderWay(held, name, provider, 'connection');
    const socket = await connect();
    if (this.stopped) { this.giveBack(held); return 'stopped'; }
    this.inFlight.add(socket);
    try {
      this.noteUnderWay(held, name, provider, 'answer');
      return await ask(socket, messageId, times);
    } finally {
      this.inFlight.delete(socket);
    }
  }

  /**
   * The extra ask, after `provider` answered the article missing twice: once more after the pause, on another
   * connection. Any other failure of it (no connection, a cut connection, an answer other than 430) leaves the two
   * asks' answer, the article missing, as before the extra ask.
   */
  private async askAgain(held: Held, name: string, provider: UsenetProvider, messageId: string, twice: { missing: string }): Promise<Answer | 'stopped'> {
    if (this.stopped) return 'stopped';
    try {
      return await this.askOn(held, name, provider, messageId, 1, () => this.anotherConnection(provider, held));
    } catch (err) {
      if (this.stopped) return 'stopped';
      this.closeUnlessAnswered(held, err);
      return twice;
    }
  }

  /**
   * After a failed read: a status line came back (an ArticleAnswerError), so the connection itself is fine, and kept.
   * After any other failure it may hold half an answer: closed.
   */
  private closeUnlessAnswered(held: Held, err: unknown): void {
    if (!(err instanceof ArticleAnswerError)) this.close(held);
  }

  /**
   * The reader's connection to `provider`: the one it holds, or a new one from the pool in its place. A reader holds at
   * most one at a time, so it never waits for a slot while it holds one.
   */
  private async connectionTo(provider: UsenetProvider, held: Held): Promise<net.Socket | tls.TLSSocket> {
    const { socket } = held;
    if (socket && held.provider === provider && !socket.destroyed && socket.writable) return socket;
    this.giveBack(held);
    const fresh = await this.pool.acquire(provider);
    held.provider = provider;
    held.socket = fresh;
    return fresh;
  }

  /**
   * A new connection to `provider` in place of the held one, after the pause: the held one is closed and the new
   * one opened in its slot under the cap during the pause (NntpConnectionPool.replace), so a check waiting for a slot
   * does not take it and the reader does not wait behind one (the prepare of the Source being played
   * goes first). It never waits for a slot while it holds one.
   */
  private async anotherConnection(provider: UsenetProvider, held: Held): Promise<net.Socket | tls.TLSSocket> {
    const { socket: old } = held;
    held.provider = undefined;
    held.socket = undefined;
    const fresh = old ? this.pool.replace(provider, old) : this.pool.acquire(provider);
    const [socket] = await Promise.all([fresh, this.pause(MISSING_ASK_AGAIN_PAUSE_MS)]);
    held.provider = provider;
    held.socket = socket;
    return socket;
  }

  /** Wait `ms`, or until the reader is stopped. */
  private pause(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise(resolve => {
      const end = () => { clearTimeout(timer); this.pauses.delete(end); resolve(); };
      const timer = setTimeout(end, ms);
      this.pauses.add(end);
    });
  }

  /** Give the held connection back to the pool, or close it when the reader was stopped. */
  private giveBack(held: Held): void {
    const { provider, socket } = held;
    held.provider = undefined;
    held.socket = undefined;
    if (!provider || !socket) return;
    if (this.stopped) socket.destroy();
    else this.pool.release(provider, socket);
  }

  /** Close the held connection. */
  private close(held: Held): void {
    held.socket?.destroy();
    held.provider = undefined;
    held.socket = undefined;
  }

  stop(): void {
    this.stopped = true;
    for (const s of this.inFlight) s.destroy();
    this.inFlight.clear();
    for (const end of [...this.pauses]) end();
    this.pool.destroyAll();
  }
}
