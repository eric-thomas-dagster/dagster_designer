import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';

/** Carrying a step from the list beside the map onto the map. Followed by hand: the desktop app takes the browser's own
 *  dragging for folders dropped on its window, so a step dragged that way never reached the map there. */
const CARRY = 'designer:carry-to-map';
export interface CarryOver { x: number; y: number; done: 'no' | 'dropped' | 'left' }

/** What the map does while a step is over it. Gives back whether it takes it. */
export function useCarriedOver(onOver: (at: CarryOver) => boolean) {
  const latest = useRef(onOver);
  latest.current = onOver;
  useEffect(() => {
    const over = (e: Event) => { if (latest.current((e as CustomEvent<CarryOver>).detail)) e.preventDefault(); };
    window.addEventListener(CARRY, over);
    return () => window.removeEventListener(CARRY, over);
  }, []);
}

/** For the list: `start` goes on a card's pointer down, and `wasCarried` says whether the click that follows is only the end of a carry. */
export function useCarry<T>(onDropped: (what: T) => void) {
  const [carried, setCarried] = useState<{ what: T; x: number; y: number } | null>(null);
  const moved = useRef(false);
  const stop = useRef<(() => void) | null>(null);
  const dropped = useRef(onDropped);
  dropped.current = onDropped;
  useEffect(() => () => stop.current?.(), []);

  const start = useCallback((down: PointerEvent, what: T) => {
    moved.current = false;
    if (down.button !== 0 || down.pointerType === 'touch') return; // a finger scrolls the list
    stop.current?.();
    const tell = (e: { clientX: number; clientY: number }, done: CarryOver['done']) =>
      !window.dispatchEvent(new CustomEvent<CarryOver>(CARRY, { cancelable: true, detail: { x: e.clientX, y: e.clientY, done } }));
    const follow = (e: globalThis.PointerEvent) => {
      if (!moved.current && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
      moved.current = true;
      e.preventDefault();
      tell(e, 'no');
      setCarried({ what, x: e.clientX, y: e.clientY });
    };
    const finish = (e: { clientX: number; clientY: number }, done: 'dropped' | 'left') => {
      stop.current?.();
      if (moved.current && tell(e, done) && done === 'dropped') dropped.current(what);
    };
    const up = (e: globalThis.PointerEvent) => finish(e, 'dropped');
    const cancel = (e: globalThis.PointerEvent) => finish(e, 'left');
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && moved.current) { e.stopPropagation(); finish(down, 'left'); } };
    window.addEventListener('pointermove', follow);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
    stop.current = () => {
      stop.current = null;
      window.removeEventListener('pointermove', follow);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      setCarried(null);
    };
  }, []);
  const wasCarried = (click: { detail: number }) => { const was = moved.current && click.detail > 0; moved.current = false; return was; };
  return { carried, start, wasCarried };
}
