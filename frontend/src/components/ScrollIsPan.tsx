import { useEffect } from 'react';
import { useReactFlow, useStoreApi } from 'reactflow';

/** A box that gets the focus outside the view (Tab, the browser's own search) is brought into it by the browser, which scrolls the
 *  drawing inside its frame: the buttons went off the edge and half the map stayed blank. This moves the map there instead. */
export function ScrollIsPan() {
  const store = useStoreApi();
  const { getViewport, setViewport } = useReactFlow();
  useEffect(() => {
    const frame = store.getState().domNode;
    if (!frame) return;
    const back = () => {
      const { scrollLeft, scrollTop } = frame;
      if (!scrollLeft && !scrollTop) return;
      frame.scrollTo({ left: 0, top: 0, behavior: 'instant' });
      const { x, y, zoom } = getViewport();
      setViewport({ x: x - scrollLeft, y: y - scrollTop, zoom });
    };
    back();
    frame.addEventListener('scroll', back);
    return () => frame.removeEventListener('scroll', back);
  }, [store, getViewport, setViewport]);
  return null;
}
