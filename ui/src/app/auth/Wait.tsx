// The wait after too many wrong tries, at the login, "Forgot your login?" and Account's current password: the seconds
// left, counting down, in the words that say what was wrong. The server counts and refuses (src/auth/guesses.ts).
import { useEffect, useState, type ReactNode } from 'react';

const inSeconds = (n: number) => (n > 0 ? `Try again in ${n} second${n === 1 ? '' : 's'}.` : 'You can try again now.');

function Countdown({ seconds }: { seconds: number }) {
  const [left, setLeft] = useState(seconds);
  useEffect(() => {
    const end = performance.now() + seconds * 1000;
    const tick = setInterval(() => {
      const now = Math.max(0, Math.ceil((end - performance.now()) / 1000));
      setLeft(now);
      if (!now) clearInterval(tick);
    }, 200);
    return () => clearInterval(tick);
  }, [seconds]);
  return (
    <>
      {/* A screen reader hears the wait once and its end, not every second of it. */}
      <span aria-hidden className="tabular-nums">{inSeconds(left)}</span>
      <span className="sr-only">{inSeconds(left && seconds)}</span>
    </>
  );
}

let answers = 0;
/** What the server said to a wrong answer, or to one given during the wait; `wrong` is the words for the first. */
export function wrongTry(r: { status: number; body: { wait?: number } }, wrong: string): ReactNode {
  if (!r.body.wait) return wrong;
  return (
    <>
      {r.status === 429 ? 'Too many wrong tries.' : wrong} <Countdown key={++answers} seconds={r.body.wait} />
    </>
  );
}
