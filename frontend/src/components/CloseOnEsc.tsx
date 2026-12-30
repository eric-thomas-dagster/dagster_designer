import { useEffect, useRef } from 'react';
import { useEscape } from '@/hooks/useEscape';
import { confirmDialog } from './Notifications';

/** Put this inside a pop-up: Esc closes it, and asks first once something was filled in. */
export function CloseOnEsc({ onClose, active = true }: { onClose: () => void; active?: boolean }) {
  const here = useRef<HTMLSpanElement>(null);
  const filledIn = useRef(false);
  const asking = useRef(false);
  useEffect(() => {
    const popup = here.current?.parentElement;
    if (!popup) return;
    // A search box, or something to try it with, is not something to lose.
    const typed = (e: Event) => { const field = e.target as HTMLInputElement | null; if (field?.type !== 'search' && !field?.closest('[data-not-kept]')) filledIn.current = true; };
    popup.addEventListener('input', typed);
    return () => popup.removeEventListener('input', typed);
  }, []);
  useEscape(async () => {
    if (!filledIn.current) return onClose();
    if (asking.current) return;
    asking.current = true;
    const leave = await confirmDialog("What you filled in here isn't saved yet. Close it and lose that?", { title: 'Close without saving?', destructive: true, confirmLabel: 'Close it' });
    asking.current = false;
    if (leave) onClose();
  }, active);
  return <span ref={here} hidden />;
}
