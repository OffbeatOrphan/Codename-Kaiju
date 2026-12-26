// Dragging a pick between the levels of the picker. It goes by the middle of the card, not by the pointer, and only
// changes the order: a card takes the place of the level it is held over, and lands wherever it is let go. Pointer
// events, so a mouse, a pen and a finger do the same; a finger holds the card for a moment first, so a swipe still
// scrolls the page.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { levelOf, type Levels } from '@/biome/levels';

const HOLD_MS = 250; // a finger rests this long before the card comes along
const SLOP_PX = 8; // a finger that moves further before that is scrolling
const START_PX = 4; // a mouse that moves less is a click
const EDGE_PX = 48; // held this near the window's edge, the page moves along

/** The card in the air: where it is drawn, and the place it would land (null: where it was). */
export interface Carried<T> {
  pick: T;
  to: number | null;
  left: number;
  top: number;
  width: number;
}

/** The place a card with its middle at `y` would take (`place`'s `to`), from the levels as drawn; null for its own. */
function landingAt<T>(levels: Levels<T>, pick: T, y: number, drawn: DOMRect[]): number | null {
  const from = levelOf(levels, pick);
  if (from < 0 || drawn.length !== levels.length) return null;
  for (let i = 0; i < from; i++) if (y <= drawn[i].bottom) return i;
  for (let i = drawn.length - 1; i > from; i--) if (y >= drawn[i].top) return i + 1;
  if (levels[from].length === 1) return null;
  return y < drawn[from].top ? from : y > drawn[from].bottom ? from + 1 : null;
}

export function useLevelDrag<T extends string>(levels: Levels<T>, drop: (pick: T, to: number) => void) {
  const list = useRef<HTMLOListElement | null>(null);
  const [carried, setCarried] = useState<Carried<T> | null>(null);
  const latest = useRef({ levels, drop });
  useLayoutEffect(() => {
    latest.current = { levels, drop };
  });
  /** Puts down what is held, with no move; set only while a pointer is down on a card. */
  const letGo = useRef<(() => void) | null>(null);
  const inAir = useRef(false);
  useEffect(() => () => letGo.current?.(), []);

  // A browser asks at the first touch whether the page may stop the scroll, so this listens from the start.
  const listRef = useCallback((el: HTMLOListElement | null) => {
    list.current = el;
    if (!el) return;
    const keepStill = (e: Event) => {
      if (inAir.current && e.cancelable) e.preventDefault();
    };
    el.addEventListener('touchmove', keepStill, { passive: false });
    el.addEventListener('contextmenu', keepStill);
    return () => {
      el.removeEventListener('touchmove', keepStill);
      el.removeEventListener('contextmenu', keepStill);
      list.current = null;
    };
  }, []);

  const grab = (pick: T) => (down: ReactPointerEvent<HTMLElement>) => {
    if (down.button !== 0 || !down.isPrimary || (down.target as Element).closest('button')) return;
    letGo.current?.();
    const card = down.currentTarget;
    const box = card.getBoundingClientRect();
    const { pointerId, clientX: x0, clientY: y0 } = down;
    const mouse = down.pointerType === 'mouse';
    let x = x0, y = y0, hold = 0, frame = 0;

    const landing = () => {
      const drawn = [...(list.current?.querySelectorAll('[data-level]') ?? [])].map((el) => el.getBoundingClientRect());
      return landingAt(latest.current.levels, pick, y + box.top + box.height / 2 - y0, drawn);
    };
    const draw = () => setCarried({ pick, to: landing(), left: box.left + x - x0, top: box.top + y - y0, width: box.width });
    /** While the list goes on past the window, a card held at that edge moves the page. */
    const scrollAlong = () => {
      const all = list.current?.getBoundingClientRect();
      if (all && y < EDGE_PX && all.top < 0) window.scrollBy(0, -8);
      else if (all && y > window.innerHeight - EDGE_PX && all.bottom > window.innerHeight) window.scrollBy(0, 8);
      frame = requestAnimationFrame(scrollAlong);
    };
    const lift = () => {
      inAir.current = true;
      card.setPointerCapture(pointerId);
      draw();
      frame = requestAnimationFrame(scrollAlong);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!inAir.current) {
        const far = Math.hypot(x - x0, y - y0);
        if (!mouse) return void (far > SLOP_PX && stop());
        if (far < START_PX) return;
        lift();
      }
      draw();
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      const to = inAir.current ? landing() : null;
      stop();
      if (to !== null) latest.current.drop(pick, to);
    };
    const cancel = (e: PointerEvent) => {
      if (e.pointerId === pointerId) stop();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !inAir.current) return;
      e.preventDefault();
      e.stopPropagation();
      stop();
    };
    const scrolled = () => {
      if (inAir.current) draw();
    };
    const stop = () => {
      clearTimeout(hold);
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('scroll', scrolled, true);
      inAir.current = false;
      letGo.current = null;
      setCarried(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('scroll', scrolled, true);
    letGo.current = stop;
    if (!mouse) hold = window.setTimeout(lift, HOLD_MS);
  };

  return { listRef, carried, grab };
}
