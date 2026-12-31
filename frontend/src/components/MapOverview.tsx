import { MiniMap, useStore, type ReactFlowState } from 'reactflow';

/** Whether a wide map has boxes that can't be seen right now. */
export function partlyHidden({ width, height, transform: [x, y, zoom], nodeInternals }: Pick<ReactFlowState, 'width' | 'height' | 'transform' | 'nodeInternals'>): boolean {
  if (width < 900) return false;
  for (const n of nodeInternals.values()) {
    if (n.hidden || !n.width || !n.height) continue;
    const at = n.positionAbsolute ?? n.position;
    const [left, top] = [at.x * zoom + x, at.y * zoom + y];
    if (left < 0 || top < 0 || left + n.width * zoom > width || top + n.height * zoom > height) return true;
  }
  return false;
}

/** The small picture of the whole map. It covers a part of the map itself, so it is only there when it helps: some of the map is out of sight, and there is room. */
export function MapOverview() {
  const show = useStore(partlyHidden);
  return show ? <MiniMap position="top-right" pannable zoomable nodeColor="#a5b4fc" ariaLabel="Overview of the whole map" /> : null;
}
