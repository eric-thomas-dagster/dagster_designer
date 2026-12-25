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

/** Between which heights a line drawn from (x0, y0) to (x1, y1) runs while it passes from `left` to `right`: the curve leaves and arrives level, and does its climbing in the middle. */
function heightsBetween(x0: number, y0: number, x1: number, y1: number, left: number, right: number): [number, number] {
  const yAt = (x: number) => {
    const u = Math.min(1, Math.max(0, (x - x0) / (x1 - x0)));
    let lo = 0, hi = 1;
    for (let i = 0; i < 20; i++) {
      const t = (lo + hi) / 2;
      if (1.5 * t * (1 - t) + t * t * t < u) lo = t; else hi = t;
    }
    return y0 + (y1 - y0) * lo * lo * (3 - 2 * lo);
  };
  const [a, b] = [yAt(left), yAt(right)];
  return [Math.min(a, b), Math.max(a, b)];
}

/**
 * A connection that skips a column (a -> c beside a -> b -> c) is drawn as one curve straight across that column, and
 * dagre happily leaves b sitting on it, so the line runs across b's header. Move any box in such a line's path down
 * until it clears the line, together with the boxes below it in its column so nothing ends up overlapping.
 *
 * Moving a box makes its own lines steeper, which can put more boxes in the way. So nothing moves past `STRETCH` times
 * the height it had: a line behind a box is better than boxes nobody can find.
 */
function clearSkippingLines(
  pos: Map<string, { x: number; y: number }>,
  items: { id: string; width: number; height: number }[],
  edges: LayoutEdge[],
): void {
  const MARGIN = 36;
  const STRETCH = 1.6;
  const dims = new Map(items.map((i) => [i.id, i]));
  const bottom = () => Math.max(...items.map((i) => pos.get(i.id)!.y + i.height));
  const top = Math.min(...items.map((i) => pos.get(i.id)!.y));
  const limit = top + Math.max((bottom() - top) * STRETCH, bottom() - top + 240);
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (const e of edges) {
      const s = pos.get(e.source), t = pos.get(e.target);
      const sd = dims.get(e.source), td = dims.get(e.target);
      if (!s || !t || !sd || !td) continue;
      const x0 = s.x + sd.width, x1 = t.x;
      if (x1 <= x0) continue;
      for (const i of items) {
        if (i.id === e.source || i.id === e.target) continue;
        const p = pos.get(i.id)!;
        // Only boxes in a column strictly between the two ends. A wider box in the source's own column pokes past
        // the source's right edge, but the line doesn't cross it.
        if (p.x <= s.x || p.x >= t.x || p.x + i.width <= x0 || p.x >= x1) continue;
        const line = heightsBetween(x0, s.y + sd.height / 2, x1, t.y + td.height / 2, p.x, p.x + i.width);
        const lo = line[0] - MARGIN, hi = line[1] + MARGIN;
        if (p.y + i.height <= lo || p.y >= hi) continue;
        const dy = hi - p.y;
        const down = items.filter((j) => j.id !== e.source && j.id !== e.target && pos.get(j.id)!.x === p.x && pos.get(j.id)!.y >= p.y);
        if (down.some((j) => pos.get(j.id)!.y + dy + j.height > limit)) continue;
        for (const j of down) pos.set(j.id, { x: p.x, y: pos.get(j.id)!.y + dy });
        moved = true;
      }
    }
    if (!moved) break;
  }
}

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
  const valid = edges.filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target);
  for (const e of valid) if (!g.hasEdge(e.source, e.target)) g.setEdge(e.source, e.target);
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
  clearSkippingLines(pos, items, valid);
  minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
  for (const i of items) {
    const p = pos.get(i.id)!;
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + i.width); maxY = Math.max(maxY, p.y + i.height);
  }
  for (const [id, p] of pos) pos.set(id, { x: p.x - minX, y: p.y - minY });
  return { pos, width: maxX - minX, height: maxY - minY };
}

/** Top-left positions (ReactFlow's convention) for every node given. `room`: extra space to keep under a box, and the least to keep between columns. `columns`: what's between them otherwise. All three are for boxes in one group. */
export function layoutLeftToRight(nodes: LayoutNode[], edges: LayoutEdge[], room = { below: 0, between: 0 }, columns = 90): Map<string, { x: number; y: number }> {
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
    inner.set(b, { ...dagreLR(ns.map((n) => ({ id: n.id, ...size(n) })), own, 40 + room.below, Math.max(columns, room.between)), padded });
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

export interface PlacedBox {
  id: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
}

const overlaps = (a: Required<PlacedBox>, b: Required<PlacedBox>, gap: number) =>
  a.x < b.x + b.width + gap && a.x + a.width + gap > b.x && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y;

/**
 * Where to put boxes that just appeared on a canvas whose other boxes stay where they are (the user arranged them,
 * or Designer did and nothing about them changed). Each new box goes just right of its upstream boxes, level with
 * them; one with no upstream goes left of its downstream boxes, or else under everything. Then it moves down until it
 * overlaps nothing. New boxes are placed upstream-first, so a chain of new boxes lines up left to right.
 */
export function placeNewBoxes(
  existing: PlacedBox[],
  fresh: { id: string; width?: number; height?: number }[],
  edges: LayoutEdge[],
): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  const full = (b: PlacedBox): Required<PlacedBox> => ({ ...b, width: size(b).width, height: size(b).height });
  const placed = new Map<string, Required<PlacedBox>>(existing.map((b) => [b.id, full(b)]));
  const pending = new Map(fresh.map((f) => [f.id, f]));
  const GAP_X = 90;
  const GAP = 30;

  const place = (f: { id: string; width?: number; height?: number }) => {
    const { width, height } = size(f);
    const ups = edges.filter((e) => e.target === f.id).map((e) => placed.get(e.source)).filter(Boolean) as Required<PlacedBox>[];
    const downs = edges.filter((e) => e.source === f.id).map((e) => placed.get(e.target)).filter(Boolean) as Required<PlacedBox>[];
    const all = Array.from(placed.values());
    let x: number;
    let y: number;
    if (ups.length) {
      x = Math.max(...ups.map((u) => u.x + u.width)) + GAP_X;
      y = Math.min(...ups.map((u) => u.y));
    } else if (downs.length) {
      x = Math.min(...downs.map((d) => d.x)) - GAP_X - width;
      y = Math.min(...downs.map((d) => d.y));
    } else if (all.length) {
      x = Math.min(...all.map((b) => b.x));
      y = Math.max(...all.map((b) => b.y + b.height)) + GAP_X;
    } else {
      x = 0;
      y = 0;
    }
    const box: Required<PlacedBox> = { id: f.id, x: Math.round(x), y: Math.round(y), width, height };
    for (let guard = 0; guard < 500; guard++) {
      const hit = all.find((b) => overlaps(box, b, GAP));
      if (!hit) break;
      box.y = hit.y + hit.height + GAP;
    }
    placed.set(f.id, box);
    out.set(f.id, { x: box.x, y: box.y });
    pending.delete(f.id);
  };

  // Upstream-first: place a new box once none of its upstream boxes are still waiting (cycles fall through in order).
  while (pending.size) {
    const ready = Array.from(pending.values()).find((f) => !edges.some((e) => e.target === f.id && pending.has(e.source)));
    place(ready ?? pending.values().next().value!);
  }
  return out;
}

/**
 * Where a box the user just dropped should settle so it covers no other box: where it was dropped if that is clear,
 * otherwise the nearest clear spot (trying right, down, left and up in growing steps). Null when it is already clear.
 */
export function nearestClearSpot(box: PlacedBox, others: PlacedBox[], gap = 24): { x: number; y: number } | null {
  const full = (b: PlacedBox): Required<PlacedBox> => ({ ...b, width: size(b).width, height: size(b).height });
  const me = full(box);
  const rest = others.filter((o) => o.id !== box.id).map(full);
  const clear = (x: number, y: number) => !rest.some((o) => overlaps({ ...me, x, y }, o, gap));
  if (clear(me.x, me.y)) return null;
  for (let step = 1; step <= 60; step++) {
    const dx = step * 20, dy = step * 20;
    const tries: [number, number][] = [[me.x, me.y + dy], [me.x + dx, me.y], [me.x, me.y - dy], [me.x - dx, me.y]];
    for (const [x, y] of tries) if (clear(x, y)) return { x: Math.round(x), y: Math.round(y) };
  }
  return null;
}
