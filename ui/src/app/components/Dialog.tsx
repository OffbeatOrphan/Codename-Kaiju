// A dialog (Base UI Dialog, restyled with role tokens): it opens over the page, Escape or
// Close closes it, and focus goes back to what opened it. Its own file, so every page uses the same one.
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Dialog as D } from '@base-ui/react/dialog';
import { cn } from '@/lib/utils';

export function Dialog({
  open, onClose, title, description, children, wide, initialFocus, finalFocus,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  wide?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus goes when it closes, when that is not simply what had focus as it opened (a form in it that focuses
   *  its own field at once hides the opener from Base UI). */
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const wasOpen = useRef(open);
  useEffect(() => {
    // Move focus to finalFocus as soon as the dialog begins closing rather than waiting for the fade-out to unmount it.
    if (wasOpen.current && !open && finalFocus?.current?.isConnected) {
      finalFocus.current.focus({ preventScroll: true });
    }
    wasOpen.current = open;
  }, [open, finalFocus]);

  return (
    <D.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <D.Portal>
        <D.Backdrop data-scrim="" className="fixed inset-0 z-40 bg-scrim transition-opacity duration-200 ease-out data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <D.Popup
          initialFocus={initialFocus}
          finalFocus={finalFocus}
          className={cn(
            'fixed top-[8vh] left-1/2 z-50 flex max-h-[84vh] w-[calc(100vw-32px)] -translate-x-1/2 flex-col overflow-hidden rounded-md border border-border bg-surface text-text shadow-[var(--pop-shadow)]',
            'transition-opacity duration-200 ease-out data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
            wide ? 'max-w-[560px]' : 'max-w-[480px]',
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border px-6 pt-5 pb-4">
            <div className="min-w-0">
              <D.Title className="m-0 text-[20px] leading-tight font-bold break-words">{title}</D.Title>
              {description && <D.Description className="m-0 mt-1 text-[13px] text-text-muted">{description}</D.Description>}
            </div>
            <D.Close className="min-h-8 shrink-0 cursor-pointer bg-transparent px-0 text-[14px] font-semibold text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2">Close</D.Close>
          </div>
          <div className="overflow-y-auto px-6 py-5">{children}</div>
        </D.Popup>
      </D.Portal>
    </D.Root>
  );
}
