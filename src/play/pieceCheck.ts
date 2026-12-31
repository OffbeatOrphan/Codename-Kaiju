/**
 * The check of every piece of the copy that would play: begun when a hunt settles on its video, for that title's
 * session, and ended when its Head start ends. The Backend does the asking, behind everything else, and goes on with it
 * by itself while the video plays.
 */
import { getActiveBackend } from '../backends/index.js';

/** The session's check: its video, and what ends it. */
const checks = new Map<string, { videoPath: string; end: () => void }>();

/** Begins the check for this session, unless it has that video's already. One for another video ends. */
export function beginPieceCheck(sessionKey: string, videoPath: string, release: { title: string; indexer?: string }): void {
  const now = checks.get(sessionKey);
  if (now?.videoPath === videoPath) return;
  const end = getActiveBackend().checkEveryPiece?.(videoPath, release);
  now?.end();
  if (end) checks.set(sessionKey, { videoPath, end });
  else checks.delete(sessionKey);
}

/** Ends the checks of the sessions that `whose` names. */
export function endPieceChecks(whose: (sessionKey: string) => boolean): void {
  for (const [sessionKey, check] of [...checks]) {
    if (!whose(sessionKey)) continue;
    checks.delete(sessionKey);
    check.end();
  }
}
