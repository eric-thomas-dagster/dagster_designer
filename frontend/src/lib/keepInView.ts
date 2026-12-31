import { useEffect } from 'react';
import { useReactFlow, useStore, useStoreApi } from 'reactflow';

type Box = { x: number; y: number; width: number; height: number };

/** How far the map must move for `box` (in screen pixels) to be seen in a `width` by `height` space; 0 when it already is. */
export function moveToShow(box: Box, width: number, height: number, margin = 24): { x: number; y: number } {
  const along = (start: number, size: number, room: number) => {
    // Bigger than the space: its start is what matters.
    if (start < margin || size > room - 2 * margin) return margin - start;
    return Math.min(0, room - margin - (start + size));
  };
  return { x: along(box.x, box.width, width), y: along(box.y, box.height, height) };
}

/** Selecting a box opens panels beside and under the map, and those covered the very box that was clicked. */
export function KeepSelectedInView() {
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  const store = useStoreApi();
  const { setViewport } = useReactFlow();
  useEffect(() => {
    if (!width || !height) return;
    // Dragging a panel's edge changes the size many times: move once it is still.
    const t = setTimeout(() => {
      const { nodeInternals, transform: [x, y, zoom] } = store.getState();
      const selected = [...nodeInternals.values()].filter((n) => n.selected && n.width && n.height);
      if (selected.length !== 1) return;
      const [n] = selected;
      const at = n.positionAbsolute ?? n.position;
      const move = moveToShow({ x: at.x * zoom + x, y: at.y * zoom + y, width: n.width! * zoom, height: n.height! * zoom }, width, height);
      if (move.x || move.y) setViewport({ x: x + move.x, y: y + move.y, zoom }, { duration: 250 });
    }, 120);
    return () => clearTimeout(t);
  }, [width, height, store, setViewport]);
  return null;
}
