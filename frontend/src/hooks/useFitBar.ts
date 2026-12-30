import { useCallback, useRef } from 'react';

const STEPS = ['tight', 'tighter', 'wrap'];

/** Sets data-tight, then data-tighter, then data-wrap on the bar, until its first child no longer runs under its last. */
export function fitBar(bar: HTMLElement) {
  STEPS.forEach((s) => delete bar.dataset[s]);
  const left = bar.firstElementChild;
  for (const step of STEPS) {
    if (!left || left.scrollWidth <= left.clientWidth) return;
    bar.dataset[step] = '';
  }
}

/**
 * A ref for a bar that shortens itself when it is too narrow; its classes say what each step hides.
 * Not a CSS container: that would trap the fixed-position menus and dialogs inside the bar.
 */
export function useFitBar() {
  const stop = useRef<(() => void) | null>(null);
  return useCallback((bar: HTMLElement | null) => {
    stop.current?.();
    stop.current = null;
    if (!bar) return;
    const fit = () => fitBar(bar);
    fit();
    const sizes = new ResizeObserver(fit);
    sizes.observe(bar);
    if (bar.lastElementChild) sizes.observe(bar.lastElementChild);
    const contents = new MutationObserver(fit);
    contents.observe(bar, { childList: true, subtree: true, characterData: true });
    stop.current = () => { sizes.disconnect(); contents.disconnect(); };
  }, []);
}
