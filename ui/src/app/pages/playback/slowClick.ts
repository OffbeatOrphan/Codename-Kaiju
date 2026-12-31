/** The slow-click time as the Playback page says and takes it: the server's own numbers (SLOW_CLICK,
 *  src/play/timeoutDefaults.ts), held to them by tests/unit/slow-click-page.test.ts. */
export const SLOW_CLICK = { defaultSeconds: 5, maxSeconds: 50 } as const;
