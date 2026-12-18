// The Default tag: marks the default Device profile, in one look wherever it is named (the Results page's profiles,
// the Install page's links).
import { cn } from '@/lib/utils';

export function DefaultTag({ className }: { className?: string }) {
  return <span className={cn('shrink-0 rounded-full bg-accent px-2 text-[13px] leading-5 font-semibold text-on-accent', className)}>Default</span>;
}
