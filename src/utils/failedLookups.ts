/**
 * The Title lookup's failed requests, told to the list being made: a list made while one failed is saved for a minute
 * only (addon/index.ts), so the title is searched again soon after the place works again.
 */

import { AsyncLocalStorage } from 'async_hooks';

/** How long a failed request of the Title lookup is left alone, and a list made without its answer saved (s). */
export const FAILED_LOOKUP_S = 60;

const listeners = new AsyncLocalStorage<() => void>();

/** Run `fn`, and call `onFailed` for each request of the Title lookup in it that failed, however late it fails. */
export const onFailedLookup = <T>(onFailed: () => void, fn: () => T): T => listeners.run(onFailed, fn);

/** Say that a request of the Title lookup failed, or is left alone as it failed within the last minute. */
export const lookupFailed = (): void => listeners.getStore()?.();

/** A failure that may pass within a minute: no answer, a limit, or the place's own fault. A place that answers it has
 *  nothing (404), or that refuses the key or token, did answer. */
export function mayPass(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/** Start an ask others may join: whoever waits for its answer hears of its failure, not only the one who started it. */
export function joinable<T>(ask: () => Promise<T>): () => Promise<T> {
  let failed = false;
  const answer = onFailedLookup(() => { failed = true; }, ask);
  return async () => {
    try { return await answer; } finally { if (failed) lookupFailed(); }
  };
}
