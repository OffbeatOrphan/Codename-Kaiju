// "Check now" in the Account page's Version part: the Kaiju Version Helper looks for a newer Version at once, and the
// page says what came of it. Beside it, when the helper last looked. None of it without a helper (development and the
// tests' copies), and no button while an update is under way or the helper needs a repair by hand: the page's top says so.
import { useState } from 'react';
import { Button, StateLine, type Tone } from '@/components/form';
import { useRepairLine } from '@/shell/repairLine';
import { isUnderWay, useNewestVersion, type Look } from './newest';

const outcome = ({ state, version }: Look): { tone: Tone; words: string } | null => {
  switch (state) {
    case 'looking':
      return { tone: 'checking', words: 'Looking for a newer version…' };
    case 'newer':
      return { tone: 'ok', words: `A newer version is out: ${version}.` };
    case 'none':
      return { tone: 'ok', words: 'This is the newest version.' };
    case 'failed':
      return { tone: 'warn', words: "Couldn't look for a newer version. Check the computer's internet connection, then try again." };
    case 'no answer':
      return { tone: 'warn', words: 'The updater on the computer did not answer. Try again in a few minutes.' };
    default:
      return null;
  }
};

export function CheckNow({ when }: { when: (at: string) => string }) {
  const { look, update, notBack, send } = useNewestVersion();
  const repair = useRepairLine();
  const [wrong, setWrong] = useState<string>();
  if (!look) return null;
  const canLook = !isUnderWay(update) && !notBack && !repair;
  const looking = look.state === 'looking';
  const says = wrong ? { tone: 'danger' as const, words: wrong } : outcome(look);
  const click = async () => {
    if (looking) return;
    setWrong((await send('look')).wrong);
  };
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* Not `disabled` while it looks: the keyboard's focus would be lost. */}
        {canLook && (
          <Button aria-disabled={looking || undefined} className="aria-disabled:cursor-not-allowed aria-disabled:opacity-[.45]" onClick={click}>
            Check now
          </Button>
        )}
        {look.lookedAt && (
          <span className="text-text-muted">
            {look.state === 'failed' ? 'Last look that worked' : 'Last looked'} <time dateTime={look.lookedAt}>{when(look.lookedAt)}</time>
          </span>
        )}
      </div>
      <div role="status">
        {canLook && says && <StateLine tone={says.tone} className="mt-2">{says.words}</StateLine>}
      </div>
    </div>
  );
}
