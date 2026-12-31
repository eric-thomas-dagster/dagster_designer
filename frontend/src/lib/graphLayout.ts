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

/** Room a group's outline takes around its boxes; the map draws it with these too. Every pixel here makes the boxes smaller, since the whole map is fitted on the screen. */
export const PAD_X = 32;
export const PAD_TOP = 64;
export const PAD_BOTTOM = 32;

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
 * dagre happily leaves b sitting on it, so the line runs across b's header. Move a box in such a line's path above or
 * below it, together with the boxes on that side in its column so nothing ends up overlapping.
 *
 * Moving a box makes its own lines steeper and can put it, or others, in the way of the next line. So a move only
 * stays when the picture as a whole gets better: a line behind a box is better than boxes far apart.
 */
function clearSkippingLines(
  pos: Map<string, { x: number; y: number }>,
  items: { id: string; width: number; height: number }[],
  edges: LayoutEdge[],
): void {
  const MARGIN = 36;
  const COVERED = 600; // One box on a line is as bad as this many pixels of climbing.
  const dims = new Map(items.map((i) => [i.id, i]));
  const lines = edges.filter((e) => pos.has(e.source) && pos.has(e.target) && pos.get(e.target)!.x > pos.get(e.source)!.x + dims.get(e.source)!.width);
  const ends = (e: LayoutEdge) => {
    const [s, t, sd, td] = [pos.get(e.source)!, pos.get(e.target)!, dims.get(e.source)!, dims.get(e.target)!];
    return { left: s.x, x0: s.x + sd.width, y0: s.y + sd.height / 2, x1: t.x, y1: t.y + td.height / 2 };
  };
  // Only boxes in a column strictly between the two ends. A wider box in the source's own column pokes past the
  // source's right edge, but the line doesn't cross it. (Moves are up and down, so this never changes.)
  const between = new Map(lines.map((e) => {
    const { left, x0, x1 } = ends(e);
    return [e, items.filter((i) => { const { x } = pos.get(i.id)!; return i.id !== e.source && i.id !== e.target && x > left && x < x1 && x + i.width > x0; })];
  }));
  const onLine = (e: LayoutEdge, i: { id: string; width: number; height: number }): [number, number] | null => {
    const [{ x0, y0, x1, y1 }, p] = [ends(e), pos.get(i.id)!];
    const [lo, hi] = heightsBetween(x0, y0, x1, y1, p.x, p.x + i.width);
    return p.y + i.height > lo - MARGIN && p.y < hi + MARGIN ? [lo - MARGIN, hi + MARGIN] : null;
  };
  const cost = () => lines.reduce((sum, e) => {
    const { y0, y1 } = ends(e);
    return sum + Math.abs(y1 - y0) + COVERED * between.get(e)!.filter((i) => onLine(e, i)).length;
  }, 0);

  let tries = Math.max(20, Math.min(400, Math.floor(400_000 / Math.max(1, lines.length * items.length))));
  let now = cost();
  for (let better = true; better && tries > 0;) {
    better = false;
    for (const e of lines) for (const i of between.get(e)!) {
      const hit = onLine(e, i);
      if (!hit || tries <= 0) continue;
      const p = pos.get(i.id)!;
      const before = new Map(pos);
      let best: Map<string, { x: number; y: number }> | null = null;
      for (const dy of [hit[1] - p.y, hit[0] - p.y - i.height]) {
        for (const j of items) {
          const q = before.get(j.id)!;
          if (q.x === p.x && (dy > 0 ? q.y >= p.y : q.y <= p.y)) pos.set(j.id, { x: q.x, y: q.y + dy });
        }
        const then = cost();
        tries--;
        if (then < now) { now = then; best = new Map(pos); }
        for (const [id, at] of before) pos.set(id, at);
      }
      if (best) { for (const [id, at] of best) pos.set(id, at); better = true; }
    }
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
  // Two groups can feed each other. Only one direction can run left to right: the one with the most lines.
  const count = new Map<string, number>();
  const key = (a: string, b: string) => `${a}\u0000${b}`;
  for (const e of valid) count.set(key(e.source, e.target), (count.get(key(e.source, e.target)) ?? 0) + 1);
  for (const e of valid) {
    const [there, back] = [count.get(key(e.source, e.target))!, count.get(key(e.target, e.source)) ?? 0];
    if (back > there || g.hasEdge(e.source, e.target) || (back === there && g.hasEdge(e.target, e.source))) continue;
    g.setEdge(e.source, e.target);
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

type Placed = { pos: Map<string, { x: number; y: number }>; width: number; height: number };

/**
 * Blocks that share nothing need not be under each other: one tall column makes everything too small to read on a wide
 * screen. Each set of linked blocks stays one map of its own, and these go side by side in as many columns as let the
 * whole be drawn largest in a space `shape` times as wide as it is high.
 */
function sideBySide(items: { id: string; width: number; height: number }[], edges: LayoutEdge[], shape: number, gapX: number, gapY: number): Placed {
  const next = new Map<string, string[]>(items.map((i) => [i.id, []]));
  for (const e of edges) { next.get(e.source)?.push(e.target); next.get(e.target)?.push(e.source); }
  const box = new Map(items.map((i) => [i.id, i]));
  const seen = new Set<string>();
  const islands: Placed[] = [];
  for (const { id: first } of items) {
    if (seen.has(first)) continue;
    const ids = [first];
    seen.add(first);
    for (let i = 0; i < ids.length; i++) for (const id of next.get(ids[i])!) if (!seen.has(id)) { seen.add(id); ids.push(id); }
    const inside = new Set(ids);
    islands.push(dagreLR(items.filter((i) => inside.has(i.id)).map((i) => box.get(i.id)!), edges.filter((e) => inside.has(e.source)), gapY, 80));
  }
  const inColumns = (n: number): Placed => {
    // Each goes in the shortest column so far, so they read left to right, then down.
    const columns = Array.from({ length: n }, () => ({ height: 0, width: 0, has: [] as { at: Placed; y: number }[] }));
    for (const at of islands) {
      const c = columns.reduce((a, b) => (b.height < a.height ? b : a));
      c.has.push({ at, y: c.height });
      c.height += at.height + gapY;
      c.width = Math.max(c.width, at.width);
    }
    const pos: Placed['pos'] = new Map();
    let x = 0;
    for (const c of columns) {
      for (const { at, y } of c.has) for (const [id, p] of at.pos) pos.set(id, { x: x + p.x, y: y + p.y });
      x += c.width + gapX;
    }
    return { pos, width: x - gapX, height: Math.max(...columns.map((c) => c.height)) - gapY };
  };
  const drawn = (p: Placed) => Math.min(shape / p.width, 1 / p.height);
  let best = inColumns(1);
  for (let n = 2; n <= Math.min(islands.length, 40); n++) {
    const with_n = inColumns(n);
    if (drawn(with_n) > drawn(best) * 1.15) best = with_n;
  }
  return best;
}

/** Top-left positions (ReactFlow's convention) for every node given. `shape`: how wide the space is for its height, to put groups that share nothing side by side; one column without it. `room`: extra space to keep under a box, and the least to keep between columns. `columns`: what's between them otherwise. All three are for boxes in one group. */
export function layoutLeftToRight(nodes: LayoutNode[], edges: LayoutEdge[], room = { below: 0, between: 0 }, columns = 60, shape?: number): Map<string, { x: number; y: number }> {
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
  const blocks = Array.from(inner.entries()).map(([b, l]) => ({
    id: b,
    width: l.width + (l.padded ? PAD_X * 2 : 0),
    height: l.height + (l.padded ? PAD_TOP + PAD_BOTTOM : 0),
  }));
  const outer = shape ? sideBySide(blocks, blockEdges, shape, 80, 60) : dagreLR(blocks, blockEdges, 60, 80);

  for (const [b, l] of inner) {
    const origin = outer.pos.get(b) ?? { x: 0, y: 0 };
    const offX = origin.x + (l.padded ? PAD_X : 0);
    const offY = origin.y + (l.padded ? PAD_TOP : 0);
    for (const [id, p] of l.pos) out.set(id, { x: Math.round(offX + p.x), y: Math.round(offY + p.y) });
  }
  return out;
}

/**
 * Where a line starts and ends. It leaves on the right and arrives on the left, as data flows. When the box it goes to is
 * wholly to the left, that would loop around both boxes, so it runs between the sides that face each other instead.
 */
export function lineEnds(at: { sourceX: number; sourceY: number; targetX: number; targetY: number }, sourceWidth?: number | null, targetWidth?: number | null) {
  const [from, to] = [at.sourceX - (sourceWidth ?? 0), at.targetX + (targetWidth ?? 0)];
  if (!sourceWidth || !targetWidth || to >= from) return { ...at, back: false };
  return { sourceX: from, sourceY: at.sourceY, targetX: to, targetY: at.targetY, back: true };
}

export interface PlacedBox {
  id: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  /** Asset group. */
  group?: string | null;
}

type FullBox = PlacedBox & { width: number; height: number };
const overlaps = (a: FullBox, b: FullBox, gap: number) =>
  a.x < b.x + b.width + gap && a.x + a.width + gap > b.x && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y;

/** Whether two group outlines, or a box and another group's outline, cover each other. */
export function blocksOverlap(boxes: PlacedBox[]): boolean {
  const blocks = new Map<string, { x0: number; y0: number; x1: number; y1: number }>();
  for (const b of boxes) {
    const { width, height } = size(b);
    const id = b.group ? `group::${b.group}` : `node::${b.id}`;
    const [x, top, bottom] = b.group ? [PAD_X, PAD_TOP, PAD_BOTTOM] : [0, 0, 0];
    const at = blocks.get(id) ?? { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    blocks.set(id, { x0: Math.min(at.x0, b.x - x), y0: Math.min(at.y0, b.y - top), x1: Math.max(at.x1, b.x + width + x), y1: Math.max(at.y1, b.y + height + bottom) });
  }
  const all = [...blocks.values()];
  return all.some((a, i) => all.slice(i + 1).some((b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0));
}

/**
 * Where to put boxes that just appeared on a canvas whose other boxes stay where they are (the user arranged them,
 * or Designer did and nothing about them changed). Each new box goes just right of its upstream boxes, level with
 * them; one with no upstream goes left of its downstream boxes, or else under everything. Then it moves down until it
 * overlaps nothing. New boxes are placed upstream-first, so a chain of new boxes lines up left to right.
 * A group that is new altogether is laid out as one block under everything, so its outline crosses no other.
 */
export function placeNewBoxes(
  existing: PlacedBox[],
  fresh: LayoutNode[],
  edges: LayoutEdge[],
): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  const full = (b: PlacedBox): FullBox => ({ ...b, width: size(b).width, height: size(b).height });
  const placed = new Map<string, FullBox>(existing.map((b) => [b.id, full(b)]));
  const known = new Set(existing.map((b) => b.group).filter(Boolean));
  const inNewGroup = (f: LayoutNode) => !!f.group && !known.has(f.group);
  const pending = new Map(fresh.filter((f) => !inNewGroup(f)).map((f) => [f.id, f]));
  const GAP_X = 90;
  const GAP = 30;

  const place = (f: LayoutNode) => {
    const { width, height } = size(f);
    const ups = edges.filter((e) => e.target === f.id).map((e) => placed.get(e.source)).filter(Boolean) as FullBox[];
    const downs = edges.filter((e) => e.source === f.id).map((e) => placed.get(e.target)).filter(Boolean) as FullBox[];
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
    const box: FullBox = { id: f.id, x: Math.round(x), y: Math.round(y), width, height };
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
  const block = layoutLeftToRight(fresh.filter(inNewGroup), edges);
  if (block.size) {
    const all = Array.from(placed.values());
    const left = all.length ? Math.min(...all.map((b) => b.x)) - PAD_X : 0;
    const top = all.length ? Math.max(...all.map((b) => b.y + b.height)) + PAD_BOTTOM + GAP : 0;
    for (const [id, p] of block) out.set(id, { x: Math.round(left + p.x), y: Math.round(top + p.y) });
  }
  return out;
}

/**
 * Where a box the user just dropped should settle so it covers no other box: where it was dropped if that is clear,
 * otherwise the nearest clear spot (trying right, down, left and up in growing steps). Null when it is already clear.
 */
export function nearestClearSpot(box: PlacedBox, others: PlacedBox[], gap = 24): { x: number; y: number } | null {
  const full = (b: PlacedBox): FullBox => ({ ...b, width: size(b).width, height: size(b).height });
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
