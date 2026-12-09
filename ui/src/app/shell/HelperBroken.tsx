// The Kaiju Version Helper does not answer and the one Codename: Kaiju fetched did not help: every page shows
// one line to paste in a terminal on the computer, above the search box, in the Status page's warning look. A page left
// open shows it too when Codename: Kaiju is not back 15 minutes after an update stopped it.
import { useRef, useState } from 'react';
import { Button, StateLine } from '@/components/form';
import { useNewestVersion } from '@/version/newest';
import { useRepairLine } from './repairLine';

export function HelperBroken() {
  const { notBack } = useNewestVersion();
  const broken = useRepairLine();
  const line = notBack ?? broken;
  const [copied, setCopied] = useState<'yes' | 'selected' | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  if (!line) return null;
  const copy = async () => {
    try {
      // As on the Install page: a LAN address over http has no clipboard API, so select the text and copy it.
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(line);
      else {
        box.current?.select();
        if (!document.execCommand('copy')) throw new Error('no copy');
      }
      setCopied('yes');
    } catch {
      box.current?.select();
      setCopied('selected');
    }
  };
  return (
    <section aria-labelledby="helper-broken-title" className="flex flex-col gap-3 rounded-md border border-l-4 border-border border-l-warn bg-warn-soft py-3 pr-3 pl-4">
      <h2 id="helper-broken-title" className="m-0 text-[17px] leading-6 font-bold">
        {notBack ? 'Codename: Kaiju is not back' : 'Updates need a repair'}
      </h2>
      <StateLine tone="warn">
        {notBack
          ? 'Codename: Kaiju has not answered for 15 minutes. Check that the computer is on and connected.'
          : 'The Kaiju Version Helper on your computer stopped, and Codename: Kaiju could not repair it. Films still play, but the computer can fall asleep during one.'}
      </StateLine>
      <p className="m-0">
        {notBack ? 'If it is, paste this line in a terminal on the computer' : 'On the computer, paste this line in a terminal'} and type the computer's password when asked. Your settings are kept. This box goes away a few minutes later.
      </p>
      <label htmlFor="helper-repair-line" className="sr-only">
        Repair line
      </label>
      <textarea
        id="helper-repair-line"
        ref={box}
        readOnly
        rows={1}
        value={line}
        spellCheck={false}
        onFocus={(e) => e.currentTarget.select()}
        className="field-sizing-content min-h-9 w-full min-w-0 resize-none rounded-sm border border-border-strong bg-surface px-3 py-2 font-mono text-[13px] leading-5 break-all text-text"
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button onClick={copy}>Copy line</Button>
        <p role="status" aria-live="polite" className="m-0 min-w-0 text-[14px]">
          {copied === 'yes' && <StateLine tone="ok">Copied.</StateLine>}
          {copied === 'selected' && <span>Selected: press Ctrl+C to copy it.</span>}
        </p>
      </div>
    </section>
  );
}
