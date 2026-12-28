/** The drawing of an agent fills the page between the app's menu and top bar, and either one leads out of it. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** On the menu and the top bar (App.tsx). index.css keeps them above the form a drawing was opened from. */
const FRAME = '[data-app-frame]';
/** What can be pressed there. The rest, such as the strip the desktop window is dragged by, is left alone. */
const PRESSED = 'a, button, input, select, [role="tab"], [role="menuitem"]';
const LEAVE = 'designer:leave-form';
const EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'focusin'] as const;

/** What was pressed in the menu or the top bar, unless it only changes how they look. */
export function wayOut(target: EventTarget | null): HTMLElement | null {
  const at = target instanceof Element ? target.closest<HTMLElement>(PRESSED) : null;
  return at?.closest(FRAME) && !at.closest('[data-stays]') ? at : null;
}

/** Closes the form a drawing was opened from, along with the drawing. */
export const leaveForm = () => window.dispatchEvent(new Event(LEAVE));

export function useLeaveForm(onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const leave = () => close.current();
    window.addEventListener(LEAVE, leave);
    return () => window.removeEventListener(LEAVE, leave);
  }, []);
}

/** Where the page starts, beside the menu and under the top bar. It follows the menu when that is made narrower. */
export function usePageSpot(): { left: number; top: number } {
  const [spot, setSpot] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const menu = document.querySelector(`nav${FRAME}`);
    const bar = document.querySelector(`header${FRAME}`);
    const measure = () => setSpot({ left: menu?.getBoundingClientRect().right ?? 0, top: bar?.getBoundingClientRect().bottom ?? 0 });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    [menu, bar].forEach((e) => e && watch.observe(e));
    return () => watch.disconnect();
  }, []);
  return spot;
}

/** While a drawing is open: a press in the menu or the top bar first asks `mayLeave`, then does what it does. */
export function useWayOut(mayLeave: () => Promise<boolean>) {
  const ask = useRef(mayLeave);
  ask.current = mayLeave;
  useEffect(() => {
    let asking = false;
    const pressed = (e: Event) => {
      const at = wayOut(e.target);
      if (!at) return;
      e.stopPropagation();
      if (e.type === 'focusin') return;
      e.preventDefault();
      if (e.type !== 'click' || asking) return;
      asking = true;
      ask.current().then((leaves) => {
        asking = false;
        if (!leaves) return;
        stop();
        leaveForm();
        // Once the form is gone. Tabs and menus open on the press, buttons on the click.
        setTimeout(() => {
          if (!at.isConnected) return;
          const how = { bubbles: true, cancelable: true, button: 0 };
          at.dispatchEvent(new PointerEvent('pointerdown', { ...how, pointerType: 'mouse' }));
          at.dispatchEvent(new MouseEvent('mousedown', how));
          at.click();
        });
      });
    };
    const stop = () => { EVENTS.forEach((n) => document.removeEventListener(n, pressed, true)); document.body.removeAttribute('data-drawing'); };
    document.body.setAttribute('data-drawing', '');
    EVENTS.forEach((n) => document.addEventListener(n, pressed, true));
    return stop;
  }, []);
}
