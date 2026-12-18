// The recovery key, shown once when a login is made (setup and Account): with Copy and Download and one plain line to
// keep it. It is the first way back in when the login is forgotten ("Forgot your login?" on the sign-in page).
import { useState } from 'react';
import { Button, StateLine } from '@/components/form';

export function RecoveryKey({ value, onDone, doneText = 'I kept it' }: { value: string; onDone: () => void; doneText?: string }) {
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  };
  const download = () => {
    const text = `Codename: Kaiju recovery key: ${value}\n\nIf you forget your login, choose "Forgot your login?" on the sign-in page and type this key.\nA new key replaces it each time the login changes.\n`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = 'codename-kaiju-recovery-key.txt';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <div data-recovery-key className="flex flex-col gap-3 p-4">
      <p className="m-0">
        Keep this recovery key somewhere safe, such as your password manager. It gets you back in if you forget your
        login, and it is shown only now.
      </p>
      <code aria-label="Recovery key" className="self-start rounded-sm border border-border-strong bg-raised px-3 py-2 text-[16px] font-semibold tracking-[0.06em] break-words">
        {value}
      </code>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={copy}>Copy</Button>
        <Button onClick={download}>Download</Button>
        <Button kind="primary" onClick={onDone}>
          {doneText}
        </Button>
        <span role="status" aria-live="polite" className="text-[14px]">
          {copied === 'copied' && <StateLine tone="ok">Copied.</StateLine>}
          {copied === 'failed' && <StateLine tone="danger">This browser didn't allow copying. Select the key and copy it, or Download it.</StateLine>}
        </span>
      </div>
    </div>
  );
}
