/**
 * Play entry wait-time defaults & Shared Selector
 *
 * Default per-content wait times for the Play entry's Backend prepare
 * step, plus the helper that selects the right timeout based on content type
 * and season-pack status. One set (the old Prefer Priority values); env only.
 */

export interface TimeoutSet {
  movies: number;
  tv: number;
  seasonPack: number;
}

export const PLAY_WAIT_DEFAULTS: TimeoutSet = { movies: 30, tv: 15, seasonPack: 30 };

export function selectTimeoutMs(
  set: TimeoutSet,
  contentType: string | undefined,
  isSeasonPack: boolean,
): number {
  const seconds = contentType === 'series'
    ? (isSeasonPack ? set.seasonPack : set.tv)
    : set.movies;
  return seconds * 1000;
}

/** Format a timeout-seconds value for log/UI display. 0 renders as ∞. */
export function formatTimeoutSeconds(seconds: number): string {
  return seconds === 0 ? '∞' : `${seconds}s`;
}

/** The slow-click time (`play.slowClickSeconds`): how long a clicked entry is waited for alone before Pulse Hunt's next
 *  Source is prepared beside it. At most 50 s: a play's first request answers within 55 s (keepAlive.ts). */
export const SLOW_CLICK = { defaultSeconds: 5, maxSeconds: 50 } as const;
