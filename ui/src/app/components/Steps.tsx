// Numbered steps with links, for walking a stranger through getting a key on another site. Each link
// opens in a new tab and says so to a screen reader.
import { ExternalLink } from 'lucide-react';

export interface Step {
  text: string;
  link?: string;
}

function linkLabel(url: string) {
  const u = new URL(url);
  const site = u.hostname.replace(/^www\./, '');
  if (/settings\/api/.test(u.pathname)) return `API settings on ${site}`;
  if (/api-information/.test(u.pathname)) return `Key form on ${site}`;
  if (/signup|register/.test(u.pathname)) return `Sign up on ${site}`;
  return `Open ${site}`;
}

export function Steps({ steps }: { steps: Step[] }) {
  return (
    <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
      {steps.map((s, i) => (
        <li key={s.text} className="grid grid-cols-[24px_minmax(0,1fr)] gap-2.5">
          <span
            aria-hidden
            className="font-display flex size-6 items-center justify-center rounded-full border border-border-strong text-[13px] font-bold tabular-nums"
          >
            {i + 1}
          </span>
          <span className="pt-px">
            <span className="sr-only">{i + 1}. </span>
            {s.text}
            {s.link && (
              <>
                {' '}
                <a
                  href={s.link}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-accent-text underline decoration-1 underline-offset-[3px] hover:decoration-2"
                >
                  {linkLabel(s.link)}
                  <ExternalLink aria-hidden size={13} />
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              </>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}
