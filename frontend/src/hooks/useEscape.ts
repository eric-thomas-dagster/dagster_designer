import { useEffect, useRef, type MouseEvent } from 'react';

// Pop-ups open now that close on Esc, the newest last: only that one closes.
const open: Array<{ close: () => void }> = [];

/** Closes a pop-up on Esc. Something inside it that uses Esc itself (a menu, a search box) calls `preventDefault` or stops the event, and goes first. */
export function useEscape(onClose: () => void, active = true): void {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (!active) return;
    const me = { close: () => latest.current() };
    open.push(me);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || open[open.length - 1] !== me) return;
      e.preventDefault();
      me.close();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      open.splice(open.indexOf(me), 1);
    };
  }, [active]);
}

/** For the dark area behind a pop-up: a press there closes it. Letting go there does not, so selecting text in a field and ending outside keeps the pop-up. */
export const pressOutside = (onClose: () => void) => ({
  onMouseDown: (e: MouseEvent) => { if (e.target === e.currentTarget) onClose(); },
});
