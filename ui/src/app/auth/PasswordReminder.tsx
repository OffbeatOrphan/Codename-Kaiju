// The reminder for a password shorter than a new one may be (one from an older Version, which keeps working): a line on
// the page after signing in, until Not now, and words by the form on Account as long as it is short.
import { Link, useLocation } from 'react-router';
import { Button, StateLine } from '@/components/form';
import { useAuth } from './auth';

/** The fewest characters of a new password: the server's MIN_PASSWORD_LENGTH (src/auth/auth.ts). */
export const MIN_PASSWORD = 10;

const SHORT = `Your password has fewer than ${MIN_PASSWORD} characters.`;

export function PasswordReminder() {
  const { remind, forgetReminder } = useAuth();
  const { pathname } = useLocation();
  if (!remind || pathname === '/account') return null; // Account says it by the form
  return (
    <section aria-label="Your password" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-l-4 border-border border-l-warn bg-warn-soft py-2 pr-3 pl-4">
      <p className="m-0">
        <StateLine tone="warn">{SHORT} A longer one is harder to guess.</StateLine>
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Link to="/account" className="font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2">
          Choose a longer one
        </Link>
        <Button
          kind="quiet"
          onClick={() => {
            forgetReminder();
            document.getElementById('main')?.focus({ preventScroll: true }); // the button is gone
          }}
        >
          Not now
        </Button>
      </div>
    </section>
  );
}

/** Above Account's login form. */
export function ShortPasswordNote() {
  const { shortPassword } = useAuth();
  if (!shortPassword) return null;
  return (
    <p className="m-0">
      <StateLine tone="warn">{SHORT} It still works, but a longer one is harder to guess: choose one below.</StateLine>
    </p>
  );
}
