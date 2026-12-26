import { useEffect, useRef, useState } from 'react';

/** The height of a panel docked at the bottom, and what its top edge needs to be dragged. */
export function useDockHeight(start = 280) {
  const [height, setHeight] = useState(start);
  const drag = useRef<{ startY: number; startH: number } | null>(null);
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (drag.current) setHeight(Math.max(160, Math.min(600, drag.current.startH + drag.current.startY - e.clientY)));
    };
    const onUp = () => {
      if (!drag.current) return;
      drag.current = null;
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);
  return {
    height,
    onMouseDown: (e: { clientY: number }) => {
      drag.current = { startY: e.clientY, startH: height };
      document.body.style.userSelect = 'none';
    },
  };
}
