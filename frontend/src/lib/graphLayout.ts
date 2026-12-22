/**
 * One left-to-right layout for the asset canvas, like Dagster's own UI: upstream on the left, downstream on the right,
 * and each asset group kept together as one block, so its outline never stretches around another group's boxes.
 *
 * Two levels, both laid out by dagre (rank by dependency, then minimise crossings):
 *   1. inside each group, its boxes, using the edges between them;
 *   2. the groups themselves, each as one block the size of its boxes plus the outline's padding, using the edges
 *      between groups.
 * Ungrouped boxes are blocks of their own. Blocks can't overlap, so neither can group outlines.
 *
 * Replaces hand-rolled layouts that disagreed with each other. Sizes are the real measured box sizes when known.
 */
import dagre from '@dagrejs/dagre';

export interface LayoutNode {
  id: string;
  width?: number;
  height?: number;
  /** Asset group; boxes in the same group are kept together. Empty = no group. */
  group?: string | null;
}

export interface LayoutEdge {
  source: string;
  target: string;
}

export const DEFAULT_NODE_W = 280;
export const DEFAULT_NODE_H = 120;

/** Room GroupOverlay's outline takes around a group's boxes (it draws 60 left/right/bottom, 80 on top for the header). */
const PAD_X = 60;
const PAD_TOP = 80;
const PAD_BOTTOM = 60;

const size = (n: LayoutNode) => ({
  width: n.width && n.width > 0 ? n.width : DEFAULT_NODE_W,
  height: n.height && n.height > 0 ? n.height : DEFAULT_NODE_H,
});

/** Lay out ids left to right; returns top-left positions relative to (0, 0) plus the overall size. */
function dagreLR(
  items: { id: string; width: number; height: number }[],
  edges: LayoutEdge[],
  nodesep: number,
  ranksep: number,
): { pos: Map<string, { x: number; y: number }>; width: number; height: number } {
  const g = new dagre.graphlib.Graph({ multigraph: false });
  g.setGraph({ rankdir: 'LR', nodesep, ranksep, marginx: 0, marginy: 0, ranker: 'network-simplex' });
  g.setDefaultEdgeLabel(() => ({}));
  const ids = new Set(items.map((i) => i.id));
  for (const i of items) g.setNode(i.id, { width: i.width, height: i.height });
  for (const e of edges) {
    if (ids.has(e.source) && ids.has(e.target) && e.source !== e.target && !g.hasEdge(e.source, e.target)) {
      g.setEdge(e.source, e.target);
    }
  }
  dagre.layout(g);
  // dagre centres each box in its column; boxes of different widths then look ragged. Left-align each column
  // (boxes sharing a centre x) the way Dagster's own asset graph does.
  const centre = new Map<string, number>();
  const colLeft = new Map<number, number>();
  for (const i of items) {
    const p = g.node(i.id) as { x: number } | undefined;
    const cx = Math.round(p && Number.isFinite(p.x) ? p.x : 0);
    centre.set(i.id, cx);
    colLeft.set(cx, Math.min(colLeft.get(cx) ?? Infinity, cx - i.width / 2));
  }
  const pos = new Map<string, { x: number; y: number }>();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const i of items) {
    const p = g.node(i.id) as { x: number; y: number } | undefined;
    const x = colLeft.get(centre.get(i.id)!) ?? 0;
    const y = (p && Number.isFinite(p.y) ? p.y : 0) - i.height / 2;
    pos.set(i.id, { x, y });
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + i.width); maxY = Math.max(maxY, y + i.height);
  }
  for (const [id, p] of pos) pos.set(id, { x: p.x - minX, y: p.y - minY });
  return { pos, width: maxX - minX, height: maxY - minY };
}

/** Top-left positions (ReactFlow's convention) for every node given. */
export function layoutLeftToRight(nodes: LayoutNode[], edges: LayoutEdge[]): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  if (nodes.length === 0) return out;

  // Blocks: one per group, one per ungrouped box.
  const blockOf = new Map<string, string>();
  const members = new Map<string, LayoutNode[]>();
  for (const n of nodes) {
    const b = n.group ? `group::${n.group}` : `node::${n.id}`;
    blockOf.set(n.id, b);
    if (!members.has(b)) members.set(b, []);
    members.get(b)!.push(n);
  }

  // 1) Inside each block.
  const inner = new Map<string, { pos: Map<string, { x: number; y: number }>; width: number; height: number; padded: boolean }>();
  for (const [b, ns] of members) {
    const padded = b.startsWith('group::');
    const own = edges.filter((e) => blockOf.get(e.source) === b && blockOf.get(e.target) === b);
    inner.set(b, { ...dagreLR(ns.map((n) => ({ id: n.id, ...size(n) })), own, 40, 90), padded });
  }

  // 2) The blocks themselves, sized with the outline's padding (and a little air) around grouped ones.
  const blockEdges: LayoutEdge[] = [];
  for (const e of edges) {
    const s = blockOf.get(e.source), t = blockOf.get(e.target);
    if (s && t && s !== t) blockEdges.push({ source: s, target: t });
  }
  const outer = dagreLR(
    Array.from(inner.entries()).map(([b, l]) => ({
      id: b,
      width: l.width + (l.padded ? PAD_X * 2 : 0),
      height: l.height + (l.padded ? PAD_TOP + PAD_BOTTOM : 0),
    })),
    blockEdges,
    70,
    130,
  );

  for (const [b, l] of inner) {
    const origin = outer.pos.get(b) ?? { x: 0, y: 0 };
    const offX = origin.x + (l.padded ? PAD_X : 0);
    const offY = origin.y + (l.padded ? PAD_TOP : 0);
    for (const [id, p] of l.pos) out.set(id, { x: Math.round(offX + p.x), y: Math.round(offY + p.y) });
  }
  return out;
}
