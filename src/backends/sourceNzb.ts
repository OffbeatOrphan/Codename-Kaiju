/**
 * Shared grab step: every Backend's check and prepare get the chosen Source's NZB here, never by calling
 * grabNzb itself. The step grabs (cache, validation, grab tracking) and logs how long that took. What the NZB
 * holds, a Scrambled RAR set too, is the Backend's to sort out: it gets the text as the indexer sent it.
 */

import { grabNzb } from './nzbGrab.js';
import { timeStep } from '../utils/stepTiming.js';
import type { BackendSource } from './types.js';

/**
 * The Source's NZB text. The grab keeps its own download timeout: its time doesn't come out of the Backend's wait.
 * Throws the grab's Source failures. `stop` (the Walk's, when it ends) cuts the grab off. `untimed`: for a Backend's
 * own Play-time check, whose step line covers the grab.
 */
export async function grabSourceNzb(
  source: BackendSource,
  opts: { logPrefix?: string; stop?: AbortSignal; untimed?: boolean } = {},
): Promise<string> {
  const { logPrefix = '', stop, untimed = false } = opts;
  const grab = () => grabNzb(source.nzbUrl, source.title, undefined, logPrefix, source.indexerName, stop);
  return untimed ? grab() : timeStep({ step: 'nzb_fetch', source: source.indexerName, title: source.title }, grab);
}
