// The Usenet page's Yamata Reactor status rail: shows readiness, shared connection pool counts
// when reported, and a quiet Check again control when attention is needed.
import { Block } from '@/components/layout';
import { Button, StateLine } from '@/components/form';
import { deriveYamataReactorRailView, type UsenetEngineStatus } from './yamataReactorModel';

export function YamataReactorRail({
  engine,
  onCheck,
}: {
  engine: UsenetEngineStatus | null;
  onCheck: () => void;
}) {
  const view = deriveYamataReactorRailView({ engine });

  return (
    <Block title="Yamata Reactor" note="Streams each Source">
      <div className="flex flex-col gap-2 px-4 py-3" role="status" aria-live="polite">
        <StateLine tone={view.tone}>{view.state}</StateLine>
        {view.summary && (
          <p className="m-0 text-[13px] text-text-muted [overflow-wrap:anywhere]">{view.summary}</p>
        )}
        {view.metrics.length > 0 && (
          <dl className="m-0 flex flex-col gap-1 border-t border-border pt-2 text-[13px]">
            {view.metrics.map((m) => (
              <div key={m.label} className="flex items-baseline justify-between gap-4">
                <dt className="text-text-muted">{m.label}</dt>
                <dd className="m-0 font-medium tabular-nums">{m.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {view.canRetry && (
          <Button kind="quiet" className="self-start" onClick={onCheck}>
            Check again
          </Button>
        )}
      </div>
    </Block>
  );
}
