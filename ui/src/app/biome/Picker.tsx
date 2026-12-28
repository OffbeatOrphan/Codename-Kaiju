// The picker of a Biome's questions: tap what you like. What is tapped is equally good at once; "Put them in order"
// gives each a level, and then the arrows and dragging move a pick above or below another, never onto its level: only
// "Equal to above" does that. Languages are in order from the start. It keeps nothing itself but what is being
// dragged: the page gives it the answer and gets the new one.
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown } from 'lucide-react';
import { Button } from '@/components/form';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { allEqual, allInOrder, atEnd, joinAbove, levelOf, place, step, tap, type Choice, type Levels } from '@/biome/levels';
import { Mark, Tick } from '@/biome/parts';
import { useLevelDrag } from '@/biome/useLevelDrag';

export interface PickerProps<T extends string> {
  /** What can be tapped, in the order it is shown. */
  options: Choice<T>[];
  /** Choices kept in a menu of this name until they are picked. */
  more?: { name: string; options: Choice<T>[] };
  /** The answer: null before there is one, `[]` for any. */
  value: Levels<T> | null;
  onChange: (value: Levels<T> | null) => void;
  /** The words of the choice that passes the question ("Any is fine"); without it there is none. */
  any?: string;
  hint?: string;
  /** Tiles with a line each, or only the names, for many short ones. */
  look?: 'tiles' | 'words';
  /** One below the other from the first tap: a main one, then backups. */
  inOrder?: boolean;
  /** The picks are wanted all together, not one or the other. */
  together?: boolean;
}

function nth(n: number) {
  const end = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th');
  return `${n}${end}`;
}

const wordLook = 'min-h-9 cursor-pointer rounded-sm border border-border-strong bg-surface px-3 py-1.5 text-left text-[14px] leading-[22px] hover:border-accent hover:bg-accent-soft max-[620px]:min-h-11';

const cardLook = 'flex min-h-10 items-center gap-0.5 rounded-sm border border-accent bg-accent-soft py-0.5 pr-1 pl-3 select-none';

export function Picker<T extends string>({ options, more, value, onChange, any, hint, look = 'tiles', inOrder = false, together = false }: PickerProps<T>) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [said, setSaid] = useState('');
  const levels = value ?? [];
  const picks = levels.flat();
  const sorted = levels.length > 1;
  const everything = [...options, ...(more?.options ?? [])];
  const shown = [...options, ...(more?.options ?? []).filter((c) => picks.includes(c.value))];
  const rest = (more?.options ?? []).filter((c) => !picks.includes(c.value));
  const nameOf = (v: T) => everything.find((c) => c.value === v)?.name ?? v;
  const namesOf = (level: T[]) => level.map(nameOf).join(together ? ' and ' : ' or ');
  const levelName = (i: number) => (!inOrder ? `${nth(i + 1)} choice` : i === 0 ? 'Main' : i === 1 ? 'Backup' : `${nth(i)} backup`);

  // A pick that moves is drawn anew on its level: the keyboard goes with it, to the first of these that can be used.
  const focusNext = useRef<string[]>([]);
  useEffect(() => {
    const wanted = focusNext.current;
    focusNext.current = [];
    const all = [...(root.current?.querySelectorAll<HTMLButtonElement>('[data-control]') ?? [])];
    wanted.map((name) => all.find((b) => b.dataset.control === name && !b.disabled)).find(Boolean)?.focus();
  }, [value]);

  const change = (next: Levels<T>, say: string, ...focus: string[]) => {
    focusNext.current = focus;
    setSaid(say);
    onChange(next.length ? next : null);
  };
  /** After a move: says where the pick is now. */
  const moved = (next: Levels<T>, pick: T, ...focus: string[]) => {
    const at = levelOf(next, pick);
    const others = next[at].filter((v) => v !== pick);
    change(next, `${nameOf(pick)}: ${levelName(at)}${others.length ? `, equal to ${namesOf(others)}` : ''}`, ...focus);
  };
  const { listRef, carried, grab } = useLevelDrag(levels, (pick, to) => moved(place(levels, pick, to), pick));
  const toggle = (pick: T) => {
    const back = picks.includes(pick) && !options.some((c) => c.value === pick);
    change(tap(levels, pick, inOrder), '', ...(back ? ['more'] : []));
  };

  const choice = (key: string, name: string, on: boolean, press: () => void, mark: number | null, about?: string, level?: string) => (
    <button
      key={key}
      type="button"
      aria-pressed={on}
      aria-describedby={level}
      onClick={press}
      className={
        look === 'words'
          ? cn(wordLook, on && 'border-accent bg-accent font-semibold text-on-accent hover:bg-accent')
          : cn(
              'flex min-h-12 cursor-pointer items-start gap-2.5 rounded-sm border border-border-strong bg-surface px-3 py-2.5 text-left leading-5 hover:bg-raised',
              on && 'border-accent bg-accent-soft hover:bg-accent-soft',
            )
      }
    >
      {look === 'tiles' && <Mark on={on}>{on && (mark ?? <Tick />)}</Mark>}
      {look === 'words' && on && (
        <span aria-hidden className="mr-1.5 inline-grid min-w-[18px] place-items-center align-middle font-bold">
          {mark ?? <Tick />}
        </span>
      )}
      {look === 'words' ? (
        name
      ) : (
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{name}</span>
          {about && <span className="block text-[13px] leading-[18px] text-text-muted">{about}</span>}
        </span>
      )}
    </button>
  );
  const anyPicked = value !== null && value.length === 0;
  const anyChoice = any && choice('any', any, anyPicked, () => { setSaid(''); onChange(anyPicked ? null : []); }, null);

  const arrow = (pick: T, way: 'up' | 'down') => {
    const Icon = way === 'up' ? ArrowUp : ArrowDown;
    return (
      <button
        type="button"
        data-control={`${way} ${pick}`}
        aria-label={`${nameOf(pick)}: ${way}`}
        disabled={atEnd(levels, pick, way)}
        onClick={() => moved(step(levels, pick, way), pick, `${way} ${pick}`, `${way === 'up' ? 'down' : 'up'} ${pick}`)}
        className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-sm text-text enabled:hover:bg-surface disabled:cursor-default disabled:opacity-[.35] max-[620px]:size-11"
      >
        <Icon aria-hidden size={16} />
      </button>
    );
  };

  /** The room between two levels, lit while a dragged card would land there. */
  const gap = (i: number) => (
    <li aria-hidden data-lit={carried?.to === i} className={cn('h-2.5 rounded-sm', carried?.to === i && 'bg-accent')} />
  );

  return (
    <div ref={root} className="flex flex-col gap-3">
      {hint && <p className="m-0 text-text-muted">{hint}</p>}
      <div role="group" aria-label="To pick" className={look === 'words' ? 'flex flex-wrap items-center gap-2' : 'grid grid-cols-2 gap-2 max-[620px]:grid-cols-1'}>
        {look === 'words' && anyChoice}
        {shown.map((c) => {
          const at = levelOf(levels, c.value);
          return choice(c.value, c.name, at >= 0, () => toggle(c.value), sorted ? at + 1 : null, c.about, sorted && at >= 0 ? `${id}-${at}` : undefined);
        })}
        {look === 'tiles' && anyChoice}
        {more && rest.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger data-control="more" className={cn(wordLook, 'font-normal')}>
              {more.name}
              <ChevronDown aria-hidden size={16} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-[min(460px,75vh)] overflow-y-auto">
              {rest.map((c) => (
                <DropdownMenuItem key={c.value} onClick={() => toggle(c.value)}>
                  {c.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {sorted && (
        <>
          <ol ref={listRef} aria-label="Your order" className="m-0 list-none p-0">
            {levels.map((level, i) => (
              <Fragment key={level.join(' ')}>
                {gap(i)}
                <li
                  data-level
                  className="grid grid-cols-[92px_minmax(0,1fr)] items-center gap-2.5 rounded-sm border border-border bg-raised p-2 pl-3 max-[620px]:grid-cols-1 max-[620px]:gap-1.5 max-[620px]:pl-2"
                >
                  <span id={`${id}-${i}`} data-level-name className="font-semibold">
                    {levelName(i)}
                    {level.length > 1 && <span className="block text-[13px] leading-[18px] font-normal text-text-muted">{together ? 'All of these' : 'Equally good'}</span>}
                  </span>
                  <span className="flex min-w-0 flex-col gap-1.5">
                    {level.map((pick) => (
                      <span
                        key={pick}
                        role="group"
                        aria-label={nameOf(pick)}
                        onPointerDown={grab(pick)}
                        className={cn(cardLook, 'cursor-grab flex-wrap [-webkit-touch-callout:none]', carried?.pick === pick && 'cursor-grabbing opacity-40')}
                      >
                        <span className="mr-2 min-w-0 flex-auto py-1 font-semibold">{nameOf(pick)}</span>
                        {/* Together, so they go below a name that leaves them no room. */}
                        <span className="ml-auto flex shrink-0 items-center gap-0.5">
                          {i > 0 && level.length === 1 && (
                            <Button
                              kind="quiet"
                              data-control={`equal ${pick}`}
                              aria-label={`${nameOf(pick)}: equal to above (${namesOf(levels[i - 1])})`}
                              onClick={() => moved(joinAbove(levels, pick), pick, `up ${pick}`, 'sort')}
                              className="mr-1.5 text-[13px] font-normal"
                            >
                              Equal to above
                            </Button>
                          )}
                          {arrow(pick, 'up')}
                          {arrow(pick, 'down')}
                        </span>
                      </span>
                    ))}
                  </span>
                </li>
              </Fragment>
            ))}
            {gap(levels.length)}
          </ol>
          <p className="m-0 text-[13px] text-text-muted">
            Drag, or use the arrows, to change the order.{' '}
            {!inOrder && (
              <Button kind="quiet" className="text-[13px] font-normal" onClick={() => change(allEqual(levels), 'All equal', 'sort')}>
                Make them all equal
              </Button>
            )}
          </p>
        </>
      )}
      {!sorted && picks.length > 1 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-sm bg-raised p-2 pl-3.5">
          <span className="min-w-0 flex-1 basis-52">
            {together
              ? 'Codename: Kaiju looks for a copy with all of these. If there is none, the one with the most of them wins. A tie goes to the bigger file.'
              : 'You like these equally.'}
          </span>
          <Button
            data-control="sort"
            className="min-h-9 font-normal"
            onClick={() => change(allInOrder(levels), `In order: ${picks.map(nameOf).join(', ')}`, `down ${picks[0]}`)}
          >
            Put them in order
          </Button>
        </div>
      )}
      {carried && (
        <div
          aria-hidden
          data-carried
          style={{ left: carried.left, top: carried.top, width: carried.width }}
          className={cn(cardLook, 'pointer-events-none fixed z-50 font-semibold shadow-pop')}
        >
          {nameOf(carried.pick)}
        </div>
      )}
      <p role="status" className="sr-only">
        {said}
      </p>
    </div>
  );
}
