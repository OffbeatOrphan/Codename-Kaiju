/**
 * Shared grab-then-hand-to-Backend step.
 *
 * Every Backend's prepare gets the chosen Source's NZB here, never by calling
 * grabNzb itself. The step grabs (cache, proxy exit-IP check, validation,
 * grab tracking), then Unscrambles a Scrambled RAR set. Unscramble runs
 * after the grab, so the NZB cache shared with health checks keeps the original. Every Backend gets the same NZB.
 */

import { config } from '../config/index.js';
import { grabNzb } from './nzbGrab.js';
import { unscrambleNzb, UNSCRAMBLE_TIME_LIMIT_MS, type UnscrambleResult } from '../archive/unscramble.js';
import { DEFAULT_HEALTH_CHECK_CONNECTION_CAP } from '../health/nntpConnection.js';
import { devSwitchOn, logStep, timeStep } from '../utils/stepTiming.js';
import { sourceFailure, GoesLastError, type BackendSource } from './types.js';
import { isWantedVideo } from '../health/fileClassifier.js';
import { enabledHealthCheckProviders } from '../play/playTimeCheck.js';

export interface SourceNzb {
  /** The NZB text to upload to the Backend. */
  nzb: string;
  /** Prepare budget left for the Backend after this step, in ms. 0 = no limit. */
  remainingMs: number;
}

/**
 * Grab the Source's NZB for upload. `budgetMs` is what's left of the prepare
 * budget (0 = no limit); the result says how much of it the Backend still has
 * after the step's own work past the grab.
 * Throws Source failures from the grab, as before, and a plain error (not a
 * Source failure) when Unscramble's retry of a read-error gets one too: nothing
 * is uploaded then. A part's first article missing (`missing-article`) is a
 * Source failure, and nothing is uploaded either. `stopChecks` stops
 * the Walk's other checks for that retry and returns the function that starts
 * them again. `goesLast` (the hunt's): asked with a Scrambled RAR set's video length, read after Unscramble
 * from volume 0's first article (for an episode, only when that file is the episode's); when it says so a GoesLastError is
 * thrown and nothing uploaded. `stop` (the Walk's, when it
 * ends) cuts the grab or the Unscramble under way off: their connections close
 * at once and the original NZB comes back unchanged (the caller stops then).
 */
export async function grabSourceNzb(
  source: BackendSource,
  opts: { budgetMs?: number; logPrefix?: string; stopChecks?: () => () => void; stop?: AbortSignal; goesLast?: (length: number) => boolean } = {},
): Promise<SourceNzb> {
  const { budgetMs = 0, logPrefix = '', stopChecks, stop, goesLast } = opts;
  // The grab keeps its own download timeout and, as before this step existed,
  // its time doesn't come out of the Backend's wait.
  const nzb = await timeStep(
    { step: 'nzb_fetch', source: source.indexerName, title: source.title },
    () => grabNzb(source.nzbUrl, source.title, undefined, logPrefix, source.indexerName, source.searchExitIp, stop),
  );
  // Work after the grab (Unscramble) comes out of the budget.
  const afterGrab = Date.now();
  let r = await unscramble(nzb, budgetMs, logPrefix, source, false, stop);
  if (r?.reason === 'read-error') {
    // A read-error is retried once, with the Walk's other checks stopped, so the
    // retry has the connection cap to itself. A retry that gets a read-error too is not uploaded (AltMount always
    // rejects a Scrambled RAR set): a plain error, so the Source is not marked dead.
    console.log(`${logPrefix}  \u{1F9E9} Unscramble read-error (${r.why}): retrying once${stopChecks ? ', the Walk\'s other checks stopped' : ''}`);
    const resumeChecks = stopChecks?.();
    try {
      const left = budgetMs > 0 ? budgetMs - (Date.now() - afterGrab) : 0;
      r = await unscramble(nzb, left > 0 ? left : budgetMs > 0 ? 1 : 0, logPrefix, source, true, stop);
    } finally {
      resumeChecks?.();
    }
    if (r?.reason === 'read-error') {
      throw new Error('Unscramble could not read the Scrambled RAR set (read-error, retried once): not uploaded');
    }
  }
  if (r?.reason === 'missing-article') {
    console.log(`${logPrefix}  \u{1F9E9} Unscramble: a part's first article is missing (${r.why}): not uploaded`);
    // A part's first article is on no provider, so the set can never be put in order and
    // AltMount refuses its original as it does every Scrambled RAR set. Nothing is uploaded. A missing article is a fact
    // about the post: a Source failure, the same dead mark AltMount's refusal gave it after a wasted import.
    throw sourceFailure('Unscramble found a part\'s first article missing (missing-article): not uploaded', false, true);
  }
  // A Scrambled RAR set's length, known only now its parts are in order: the video volume 0 holds first, for an
  // episode the episode's own file.
  const first = r?.changed ? r.first : undefined;
  const wanted = first?.name !== undefined && isWantedVideo(first.name, source.episodePattern);
  const length = wanted ? first?.length : undefined;
  if (length !== undefined) {
    console.log(`${logPrefix}  \u{1F9E9} Unscrambled RAR set: its video runs ${(length / 60).toFixed(1)} min`);
    if (goesLast?.(length)) throw new GoesLastError(length);
  }
  const remainingMs = budgetMs > 0 ? Math.max(1, budgetMs - (Date.now() - afterGrab)) : 0;
  return { nzb: r ? r.nzb : nzb, remainingMs };
}

/**
 * Unscramble on the health-check providers, one Source at a time: up to
 * 15 s from its turn, the wait and the reads both within the budget. Never throws:
 * null when Unscramble itself failed, and the original goes up.
 */
async function unscramble(nzb: string, budgetMs: number, logPrefix: string, source: BackendSource, retry = false, stop?: AbortSignal): Promise<UnscrambleResult | null> {
  const t0 = Date.now();
  const step = { step: 'unscramble', source: source.indexerName, title: source.title, ...(retry ? { retry: true } : {}) } as const;
  try {
    const hc = config.healthChecks;
    const connections = hc?.maxTotalConnections ?? DEFAULT_HEALTH_CHECK_CONNECTION_CAP;
    const providers = enabledHealthCheckProviders();
    const r = await unscrambleNzb(nzb, providers, UNSCRAMBLE_TIME_LIMIT_MS, { connections, budgetMs: budgetMs > 0 ? budgetMs : undefined, stop });
    // With the dev switch on, the line names the read that failed: the part, the provider and its answer.
    const why = devSwitchOn() && r.why ? { why: r.why } : {};
    logStep({ ...step, ms: r.ms, wait_ms: r.waitMs, result: r.changed ? 'unscrambled' : r.reason, parts: r.parts, ...why });
    if (r.changed) console.log(`${logPrefix}  \u{1F9E9} Unscrambled RAR set: ${r.parts} parts renamed in volume order (${r.ms} ms)`);
    else if (r.reason === 'stopped') console.log(`${logPrefix}  \u{1F9E9} Unscramble stopped: its Walk ended (${r.ms} ms)`);
    else if (r.reason !== 'not-scrambled' && r.reason !== 'read-error' && r.reason !== 'missing-article') console.log(`${logPrefix}  \u{1F9E9} Unscramble skipped (${r.reason}, ${r.parts} parts, ${r.ms} ms): uploading the original NZB`);
    return r;
  } catch (err) {
    logStep({ ...step, ok: false, ms: Date.now() - t0, result: 'failed' });
    console.warn(`${logPrefix}  \u{1F9E9} Unscramble failed (${(err as Error).message}): uploading the original NZB`);
    return null;
  }
}
