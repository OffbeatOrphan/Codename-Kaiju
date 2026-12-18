// A password field with Show and Hide (changing the login must lock nobody out), built on the
// shared TextField so its label, hint and error in words stay the same.
import { useState, type ComponentPropsWithRef, type ReactNode } from 'react';
import { TextField } from './form';

type Props = Omit<ComponentPropsWithRef<'input'>, 'type'> & { label: string; hint?: ReactNode; error?: ReactNode; wrapClass?: string };

export function PasswordField(props: Props) {
  const [shown, setShown] = useState(false);
  return (
    <div className="relative min-w-0">
      <TextField {...props} type={shown ? 'text' : 'password'} className="pr-16" />
      <button
        type="button"
        onClick={() => setShown((s) => !s)}
        aria-label={`${shown ? 'Hide' : 'Show'} ${props.label.toLowerCase()}`}
        aria-pressed={shown}
        className="absolute top-[27px] right-1 h-7 cursor-pointer rounded-sm px-2 text-[13px] font-semibold text-accent-text hover:bg-raised"
      >
        {shown ? 'Hide' : 'Show'}
      </button>
    </div>
  );
}
