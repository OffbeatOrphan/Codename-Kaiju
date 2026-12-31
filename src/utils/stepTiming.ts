/**
 * Step timing.
 *
 * One structured log line per step, in one format a tool can parse from
 * `docker logs`: the tag `[KAIJU-STEP] ` followed by a single-line JSON object.
 * Fields: step, source, ms, ok, t (end time, ISO), then ref / title / extras.
 * Lines never carry URLs or keys: callers pass names and numbers only.
 * With Field Notes off (src/utils/appLog.ts) the log gets no title, ref or other name of them; a listener still does.
 * The dev switch (the `devDiagnostics` setting, off in a release): with it on, every line ends with `dev: true`,
 * and diagnostic lines and fields are written only while `devSwitchOn()`; with it off, the lines are exactly a release's.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { withoutBracedPasswords } from './appLog.js';
import { lookupFailed, mayPass } from './failedLookups.js';

export const STEP_LOG_TAG = '[KAIJU-STEP]';

export const STEP_NAMES = [
  'indexer_page', 'play_check', 'nzb_fetch', 'import_wait', 'first_byte', 'played', 'play_failed',
  // The stream list's own steps: the whole request (`list`, with the process trace), then its parts.
  'list', 'list_filter', 'list_sort', 'list_build', 'regeneration_group', 'head_start',
  // The title lookup's lines, dev switch only: what it waited for and the whole of it, and each request to a title place.
  'title_lookup', 'title_request',
  // Kaiju Search's lines, dev switch only: one per indexer and way of asking, and one when strict alone leaves nothing.
  'search',
  // The video's sending (src/play/streamMeter.ts): one per long wait for the Yamata Reactor, and one when a stream ends.
  // `stream_reconnect` was AltMount's; kept for the logs of before 0.9.0.
  'stream_reconnect', 'stream_wait', 'stream_end',
  // The Distributor's gate: when it opened for a copy, or ended. Before 0.9.6 it was two lines, `gate_send` and `gate_open`.
  'gate',
  // Its check of every piece of a copy, done or stopped: what it found (distributor/CONTRACT.md, `/v1/check`).
  'forewatch',
  // A hole its check ahead found in a copy that plays (`ms` 0): `result` is `hole` or `big_hole`.
  'check_ahead_hole',
] as const;
export type StepName = (typeof STEP_NAMES)[number];

export interface StepFields {
  step: StepName;
  /** Source or indexer name; omit when the step has none. */
  source?: string;
  ok?: boolean;
  /** Title the step worked for, when known. */
  title?: string;
  [extra: string]: unknown;
}

const refStore = new AsyncLocalStorage<string>();
/** Whose showing it is when not a Player's: `try-it`, setup's Poke the Beast. Its step lines and its Status page entry
 *  are marked so (`by`). */
export type ShowingBy = 'try-it';

/** Whose work the lines inside are, when not a Player's (ShowingBy). */
const byStore = new AsyncLocalStorage<ShowingBy>();

let devSwitch: () => boolean = () => false;

/** Read the dev switch through `read` (config/index.ts binds the setting); off until it is bound. */
export function bindDevSwitch(read: () => boolean): void {
  devSwitch = read;
}

/** Whether the dev switch is on: every diagnostic line and field goes behind it. */
export function devSwitchOn(): boolean {
  return devSwitch() === true;
}

/** Run `fn` with a request reference (the Stremio id) added to every step line inside it. */
export function withStepRef<T>(ref: string, fn: () => T): T {
  return refStore.run(ref, fn);
}

/** Run `fn` with every step line inside it marked as `by`'s (`by: "try-it"`): setup's Poke the Beast, a showing with no Player
 *  , so a tool tells its lines from a Player's. */
export function withStepMark<T>(by: ShowingBy, fn: () => T): T {
  return byStore.run(by, fn);
}

type StepListener = (rec: Record<string, unknown> & { step: StepName; ms: number }) => void;
const listeners: StepListener[] = [];

/** Hear every step line as it is written (the Status page's plays). A listener never changes or stops the line. */
export function onStepLine(listener: StepListener): void {
  listeners.push(listener);
}

/** Write one step line. */
export function logStep(fields: StepFields & { ms: number }): void {
  const { step, source, ms, ok = true, title, ...extra } = fields;
  const ref = refStore.getStore();
  const rec: Record<string, unknown> = { step, source, ms: Math.round(ms), ok, t: new Date().toISOString(), ref, title, ...extra };
  const by = byStore.getStore();
  if (by) rec.by = by;
  if (devSwitchOn()) rec.dev = true;
  console.log(`${STEP_LOG_TAG} ${withoutBracedPasswords(JSON.stringify(rec))}`);
  for (const listener of listeners) {
    try {
      listener(rec as Record<string, unknown> & { step: StepName; ms: number });
    } catch { /* a listener never stops the work */ }
  }
}

/** Run `fn`, then log one line with the elapsed time (ok=false when it throws). Never changes the result. */
export async function timeStep<T>(fields: StepFields, fn: () => Promise<T>, after?: (result: T) => Partial<StepFields>): Promise<T> {
  const t0 = Date.now();
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    logStep({ ...fields, ok: false, ms: Date.now() - t0 });
    throw err;
  }
  logStep({ ...fields, ...(after?.(result) ?? {}), ms: Date.now() - t0 });
  return result;
}

/** Run a synchronous `fn`, then log one line with the elapsed time (ok=false when it throws). Never changes the result. */
export function timeStepSync<T>(fields: StepFields, fn: () => T, after?: (result: T) => Partial<StepFields>): T {
  const t0 = performance.now();
  let result: T;
  try {
    result = fn();
  } catch (err) {
    logStep({ ...fields, ok: false, ms: performance.now() - t0 });
    throw err;
  }
  logStep({ ...fields, ...(after?.(result) ?? {}), ms: performance.now() - t0 });
  return result;
}

/**
 * A play's two events, lines with `ms` 0: `played`, a Source's video is served to the player now; `play_failed`,
 * a Source failed for the play, with Codename: Kaiju's reason. A play's top pick and why it failed are read only from these
 * lines, so the console lines beside them can be reworded freely.
 */
export function logPlayed(title: string, source: string | undefined, dev: { flow?: string; proof?: string; video?: string; numbers?: unknown[] } = {}): void {
  // With the dev switch on, Search Flow's mark of the Source played and the name of its video file,
  // from which an allowed word can be offered; and an anime episode's numbers, each with its names (counted
  // straight through or in its own cour), by which a release named by its number can be judged.
  const extra = devSwitchOn() ? Object.fromEntries(Object.entries(dev).filter(([, v]) => v)) : {};
  logStep({ step: 'played', source: source || undefined, title, ms: 0, ...extra });
}

export function logPlayFailed(title: string, source: string | undefined, err: unknown): void {
  logStep({ step: 'play_failed', source: source || undefined, title, ms: 0, ok: false, reason: stepReason(err) });
}

/** An error's message as a step line may carry it: one line, no address (`<url>`), no file path after a colon. */
export function stepReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return (message.split('\n')[0] ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/:\s*\/\S.*$/, '')
    .trim()
    .slice(0, 200);
}

/** Time one page request to an indexer (`source` = indexer name, `page` 1 = first page). Never changes the result. */
export function timeIndexerPage<T>(source: string, page: number, fn: () => Promise<T>): Promise<T> {
  return timeStep({ step: 'indexer_page', source, page }, fn);
}

/** With the dev switch on, say how long the title lookup waited: for one `place` (not ok when it missed its limit), or,
 *  with none, the whole of it. */
export function logTitleLookup(ms: number, place?: string, ok = true): void {
  if (devSwitchOn()) logStep({ step: 'title_lookup', ...(place ? { place } : {}), ms, ok });
}

/** Time one request to a place the title lookup asks (`place`: Cinemeta, TMDB, TVDB, AniList; `ask`: what it is asked
 *  for), with the dev switch on only. The line says `place`, never `source`: a source is an indexer's. Never changes the
 *  result. With the switch on or off, a failure that may pass is told to the list being made (`lookupFailed`). */
export async function timeTitleRequest<T>(place: string, ask: string, fn: () => Promise<T>, page?: number): Promise<T> {
  try {
    return await (devSwitchOn() ? timeStep({ step: 'title_request', place, ask, ...(page === undefined ? {} : { page }) }, fn) : fn());
  } catch (error) {
    if (mayPass(error)) lookupFailed();
    throw error;
  }
}

/** Parse one log line (docker prefixes allowed); null when it is not a step line. */
export function parseStepLine(line: string): (Record<string, any> & { step: string; ms: number }) | null {
  const i = line.indexOf(`${STEP_LOG_TAG} `);
  if (i < 0) return null;
  try {
    return JSON.parse(line.slice(i + STEP_LOG_TAG.length + 1));
  } catch {
    return null;
  }
}
