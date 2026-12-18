/**
 * Wrong answers wait: one count for signing in, "Forgot your login?" and the current password on the Account page. Five
 * wrong tries are free; from then on each one starts a wait, 1 second, then doubling to at most a minute. A right answer
 * clears the count, and so does an hour without a try. Nobody is ever locked out: after the wait the right answer works.
 *
 * Counted for each connection's own address, so one device's wrong tries don't slow another. What a request says about
 * where it comes from (X-Forwarded-For, which `trust proxy` makes `req.ip` of) is not looked at: anyone can write it.
 * Devices that reach Codename: Kaiju through one address, such as a reverse proxy's, share one count, except a browser that
 * signed in before: it carries a signed mark (src/auth/mark.ts) and is counted by that mark and the address, apart from
 * strangers. A mark of its own is slowed like any other try, and one from before the login changed shares one count with
 * the others of its kind; one that can't be read counts as none.
 */

import type { Request, Response } from 'express';
import { whose } from './mark.js';

const FREE_TRIES = 5;
const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 60_000;
/** After this long without a try an address's count is forgotten. */
const FORGET_MS = 60 * 60_000;
/** The most addresses counted at once; past it the one that tried longest ago is forgotten. */
const MOST_ADDRESSES = 10_000;

interface Count { wrong: number; until: number; last: number }

/** One try. `wait`: seconds still to wait, and nothing may be checked; else it ends with one of the three below. */
export interface Try {
  wait: number;
  right: () => void;
  /** The seconds to wait before the next try, when there are any. */
  wrong: () => number | undefined;
  /** It was no guess: nothing was checked. */
  none: () => void;
}

const waitAfter = (wrong: number) => (wrong < FREE_TRIES ? 0 : Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (wrong - FREE_TRIES)));
const seconds = (ms: number) => Math.ceil(ms / 1000);

/** `now` never goes back, as a computer's clock can when it is set: a wait must end. */
export function createGuesses(now: () => number = () => performance.now()) {
  const counts = new Map<string, Count>(); // the address that tried longest ago first

  const countOf = (address: string): Count => {
    const at = now();
    for (const [key, c] of counts) {
      if (at - c.last <= FORGET_MS && counts.size <= MOST_ADDRESSES) break;
      counts.delete(key);
    }
    const c = counts.get(address) ?? { wrong: 0, until: 0, last: at };
    counts.delete(address);
    counts.set(address, Object.assign(c, { last: at }));
    return c;
  };

  return {
    /** A try begins. It counts as wrong until it is known to be right, so many at once are no way round the wait. */
    begin(req: Request): Try {
      const mark = whose(req);
      const address = `${typeof mark === 'object' ? `mark ${mark.browser} at ` : mark === 'old' ? 'old marks at ' : ''}${req.socket.remoteAddress ?? ''}`;
      const c = countOf(address);
      const left = c.until - now();
      if (left > 0) return { wait: seconds(left), right: () => {}, wrong: () => undefined, none: () => {} };
      c.wrong++;
      const own = (c.until = now() + waitAfter(c.wrong));
      return {
        wait: 0,
        right: () => { counts.delete(address); },
        wrong: () => {
          const wait = waitAfter(c.wrong);
          c.until = now() + wait;
          return seconds(wait) || undefined;
        },
        none: () => {
          c.wrong--;
          if (c.until === own) c.until = 0; // a wait another try began meanwhile stays
        },
      };
    },
  };
}

export type Guesses = ReturnType<typeof createGuesses>;

/** The answer to a try made during the wait; `field` names the form field it belongs to. */
export function stillWaiting(res: Response, wait: number, field?: string): void {
  res.setHeader('Retry-After', String(wait));
  res.status(429).json({ error: `Too many wrong tries. Try again in ${wait} second${wait === 1 ? '' : 's'}.`, wait, ...(field ? { field } : {}) });
}
