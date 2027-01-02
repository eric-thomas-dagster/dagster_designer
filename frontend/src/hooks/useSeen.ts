import { useEffect, useRef, useState } from 'react';

/** Whether it has been on screen, or nearly: what it shows is only asked for then. */
export function useSeen<T extends Element>() {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (seen || !ref.current) return;
    const watch = new IntersectionObserver((all) => { if (all.some((e) => e.isIntersecting)) setSeen(true); }, { rootMargin: '200px' });
    watch.observe(ref.current);
    return () => watch.disconnect();
  }, [seen]);
  return [ref, seen] as const;
}
