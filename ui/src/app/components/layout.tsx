// Page layout: a page head (22px title, one-line summary), then one grid on every page: the main
// column and a 320px rail beside it from 1280px (below that the rail goes under the main column), 40px apart.
// Section heads are one line (17px title, then a short summary); boxes share one radius and border.
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The page's title. It takes focus when the page is opened from another page, so a screen reader hears where it is. */
export function PageHead({ title, sub }: { title: string; sub?: ReactNode }) {
  const h1 = useRef<HTMLHeadingElement>(null);
  // Before the page is painted: a search result that lands on a setting drawn along with the title takes the focus after it.
  useLayoutEffect(() => {
    document.title = `${title} · Codename: Kaiju`;
    if (window.history.state?.idx > 0) h1.current?.focus();
  }, [title]);
  return (
    <div className="min-w-0">
      <h1 ref={h1} tabIndex={-1} className="m-0 text-[22px] leading-7 font-bold tracking-[-0.01em] outline-none">
        {title}
      </h1>
      {sub && <p className="m-0 mt-0.5 text-text-muted">{sub}</p>}
    </div>
  );
}

/** Main column plus rail. */
export function MainAndRail({ main, rail }: { main: ReactNode; rail?: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-y-8 xl:grid-cols-[minmax(0,1fr)_320px] xl:gap-x-10">
      <div className="flex min-w-0 flex-col gap-8">{main}</div>
      {rail && <div className="flex min-w-0 flex-col gap-8">{rail}</div>}
    </div>
  );
}

export const box = 'rounded-md border border-border bg-surface';

/** A titled block: a one-line head, then one box. */
export function Block({ title, note, children, className }: { title: string; note?: ReactNode; children: ReactNode; className?: string }) {
  const hid = useId();
  return (
    <section aria-labelledby={hid} className={cn('min-w-0', className)}>
      <div className="mb-2 flex min-h-7 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h2 id={hid} className="m-0 text-[17px] leading-6 font-bold">
          {title}
        </h2>
        {note && <span className="min-w-0 text-[13px] text-text-muted">{note}</span>}
      </div>
      <div className={cn(box, 'overflow-hidden')}>{children}</div>
    </section>
  );
}

/** Every table row: the same height floor, padding and divider. */
export const row = 'min-h-[56px] px-4 py-2.5 border-b border-border last:border-b-0';
