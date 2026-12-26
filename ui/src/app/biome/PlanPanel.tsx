// "What Codename: Kaiju will do": the panel beside a Biome's questions. It says a Biome's answers back as steps, from
// the first choice down to what never plays, and changes with every pick. The words are words.ts's.
import { Ban } from 'lucide-react';
import { Block } from '@/components/layout';
import type { BiomeDraft } from '@/biome';
import { planOf, type PlanPart, type PlanStep } from '@/biome/words';
import { cn } from '@/lib/utils';

const look: Record<PlanPart['look'], string> = { strong: 'font-semibold', plain: '', quiet: 'text-text-muted' };

/** The mark on the line that joins the steps: filled for the first choice, a crossed circle for Never. */
function Mark({ kind }: { kind: PlanStep['kind'] }) {
  if (kind === 'never') return <Ban aria-hidden size={15} strokeWidth={2.5} className="absolute top-[3px] left-0 text-danger" />;
  return <span aria-hidden className={cn('absolute top-[6px] left-[3px] size-[9px] rounded-full border-2', kind === 'first' ? 'border-accent bg-accent' : 'border-border-strong bg-surface')} />;
}

export function PlanPanel({ answers, className }: { answers: BiomeDraft; className?: string }) {
  const plan = planOf(answers);
  return (
    <Block title="What Codename: Kaiju will do" className={className}>
      {/* A change is read out by itself, not the whole panel after each pick. */}
      <div role="status" aria-atomic="false" className="flex flex-col gap-2 px-4 py-3">
        <p className="m-0 text-[13px] text-text-muted">{plan.intro}</p>
        {plan.language && <p className="m-0">{plan.language}</p>}
        {plan.steps.length > 0 && (
          <ol className="m-0 mt-1 list-none p-0">
            {plan.steps.map((step, i) => (
              <li key={i} className="relative pb-3 pl-6 [overflow-wrap:anywhere] last:pb-0">
                {i < plan.steps.length - 1 && <span aria-hidden className="absolute top-[18px] -bottom-[3px] left-[7px] w-px bg-border-strong" />}
                <Mark kind={step.kind} />
                <span className={cn('block text-[13px]', step.kind === 'never' ? 'font-bold text-danger' : 'text-text-muted')}>{step.when}</span>
                <span className={cn('block', step.kind === 'first' && 'text-[16px] leading-[23px]')}>
                  {step.parts.map((part, j) => (
                    <span key={j} className={look[part.look]}>
                      {part.text}
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </Block>
  );
}
