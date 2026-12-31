import { describe, expect, it } from 'vitest';
import { blocksOverlap, layoutLeftToRight, placeNewBoxes, nearestClearSpot, DEFAULT_NODE_W, DEFAULT_NODE_H, PAD_BOTTOM, PAD_TOP } from './graphLayout';

// A shop: raw files -> staging -> marts -> reports, across four groups, plus an ungrouped box.
const nodes = [
  { id: 'raw_orders', group: 'raw' }, { id: 'raw_customers', group: 'raw' }, { id: 'raw_payments', group: 'raw' },
  { id: 'stg_orders', group: 'staging', width: 360 }, { id: 'stg_customers', group: 'staging' }, { id: 'stg_payments', group: 'staging' },
  { id: 'orders', group: 'marts' }, { id: 'customers', group: 'marts', height: 180 },
  { id: 'revenue_report', group: 'reports' }, { id: 'loose_note', group: null },
];
const edges = [
  { source: 'raw_orders', target: 'stg_orders' }, { source: 'raw_customers', target: 'stg_customers' },
  { source: 'raw_payments', target: 'stg_payments' }, { source: 'stg_orders', target: 'orders' },
  { source: 'stg_payments', target: 'orders' }, { source: 'stg_customers', target: 'customers' },
  { source: 'orders', target: 'customers' }, { source: 'orders', target: 'revenue_report' },
];
const w = (id: string) => nodes.find((n) => n.id === id)?.width ?? DEFAULT_NODE_W;
const h = (id: string) => nodes.find((n) => n.id === id)?.height ?? DEFAULT_NODE_H;

describe('layoutLeftToRight', () => {
  const pos = layoutLeftToRight(nodes, edges);

  it('places every node', () => {
    expect(pos.size).toBe(nodes.length);
  });

  it('puts every box to the right of the boxes it depends on', () => {
    for (const e of edges) {
      expect(pos.get(e.target)!.x, `${e.source} -> ${e.target}`).toBeGreaterThanOrEqual(pos.get(e.source)!.x + w(e.source));
    }
  });

  it("keeps group outlines (boxes + GroupOverlay's padding) from overlapping each other or ungrouped boxes", () => {
    const boxes = new Map<string, { x1: number; y1: number; x2: number; y2: number }>();
    for (const n of nodes) {
      const p = pos.get(n.id)!;
      const key = n.group ?? `node:${n.id}`;
      const pad = n.group ? { l: 60, t: 80, r: 60, b: 60 } : { l: 0, t: 0, r: 0, b: 0 };
      const b = boxes.get(key) ?? { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
      boxes.set(key, {
        x1: Math.min(b.x1, p.x - pad.l), y1: Math.min(b.y1, p.y - pad.t),
        x2: Math.max(b.x2, p.x + w(n.id) + pad.r), y2: Math.max(b.y2, p.y + h(n.id) + pad.b),
      });
    }
    const list = Array.from(boxes.entries());
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const [an, a] = list[i];
        const [bn, b] = list[j];
        const overlap = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        expect(overlap, `${an} overlaps ${bn}`).toBe(false);
      }
    }
  });

  it('is deterministic', () => {
    expect(Array.from(layoutLeftToRight(nodes, edges))).toEqual(Array.from(pos));
  });
});

describe('placeNewBoxes', () => {
  const W = 280, H = 120;
  it('puts a new downstream box right of its upstream, level with it', () => {
    const pos = placeNewBoxes([{ id: 'a', x: 100, y: 260, width: W, height: H }], [{ id: 'b', width: W, height: H }], [{ source: 'a', target: 'b' }]);
    expect(pos.get('b')).toEqual({ x: 100 + W + 90, y: 260 });
  });
  it('moves down instead of covering a box already there', () => {
    const pos = placeNewBoxes(
      [{ id: 'a', x: 0, y: 0, width: W, height: H }, { id: 'c', x: W + 90, y: 0, width: W, height: H }],
      [{ id: 'b', width: W, height: H }],
      [{ source: 'a', target: 'b' }],
    );
    expect(pos.get('b')!.x).toBe(W + 90);
    expect(pos.get('b')!.y).toBeGreaterThanOrEqual(H + 30);
  });
  it('lines up a chain of new boxes left to right', () => {
    const pos = placeNewBoxes(
      [{ id: 'a', x: 0, y: 0, width: W, height: H }],
      [{ id: 'c', width: W, height: H }, { id: 'b', width: W, height: H }],
      [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }],
    );
    expect(pos.get('b')!.x).toBeLessThan(pos.get('c')!.x);
    expect(pos.get('b')!.y).toBe(0);
    expect(pos.get('c')!.y).toBe(0);
  });
  it('keeps the outline of a new group clear of the ones there, whatever it reads', () => {
    const existing = [{ id: 'a', x: 0, y: 0, width: W, height: H, group: 'one' }, { id: 'b', x: 900, y: 400, width: W, height: H, group: 'two' }];
    const fresh = ['p', 'q', 'r'].map((id) => ({ id, group: 'new' }));
    const pos = placeNewBoxes(existing, fresh, [{ source: 'p', target: 'q' }, { source: 'q', target: 'r' }, { source: 'a', target: 'p' }]);
    // The map draws that much room above and below the boxes.
    expect(Math.min(...fresh.map((f) => pos.get(f.id)!.y)) - PAD_TOP).toBeGreaterThanOrEqual(400 + H + PAD_BOTTOM);
    expect(pos.get('p')!.x).toBeLessThan(pos.get('q')!.x);
    expect(pos.get('q')!.x).toBeLessThan(pos.get('r')!.x);
  });
  it('puts an unconnected box under everything', () => {
    const pos = placeNewBoxes([{ id: 'a', x: 50, y: 0, width: W, height: H }], [{ id: 'z' }], []);
    expect(pos.get('z')).toEqual({ x: 50, y: H + 90 });
  });
});

describe('blocksOverlap', () => {
  const [W, H] = [220, 100];
  it('sees outlines that cross though no boxes do, and never after a layout', () => {
    const boxes = [{ id: 'a', x: 0, y: 0, width: W, height: H, group: 'one' }, { id: 'b', x: 0, y: H + PAD_TOP, width: W, height: H, group: 'two' }];
    expect(blocksOverlap(boxes)).toBe(true);
    expect(blocksOverlap(boxes.map((b) => ({ ...b, group: 'one' })))).toBe(false);
    const pos = layoutLeftToRight(boxes, []);
    expect(blocksOverlap(boxes.map((b) => ({ ...b, ...pos.get(b.id)! })))).toBe(false);
  });
});

describe('nearestClearSpot', () => {
  it('leaves a box that covers nothing alone', () => {
    expect(nearestClearSpot({ id: 'a', x: 0, y: 0 }, [{ id: 'b', x: 1000, y: 0 }])).toBeNull();
  });
  it('slides a box dropped on another to a spot that covers nothing', () => {
    const p = nearestClearSpot({ id: 'a', x: 10, y: 10, width: 280, height: 120 }, [{ id: 'b', x: 0, y: 0, width: 280, height: 120 }]);
    expect(p).not.toBeNull();
    const clearY = p!.y >= 120 + 24 || p!.y + 120 + 24 <= 0;
    const clearX = p!.x >= 280 + 24 || p!.x + 280 + 24 <= 0;
    expect(clearX || clearY).toBe(true);
  });
});

describe('connections that skip a column', () => {
  it('keep the box they pass clear of the line', () => {
    const H = 120;
    const pos = layoutLeftToRight(
      ['a', 'b', 'c'].map((id) => ({ id, width: 280, height: H })),
      [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }, { source: 'a', target: 'c' }],
    );
    // The a -> c curve runs between the centres of a and c; b must sit fully above or below that band.
    const lineY = [pos.get('a')!.y + H / 2, pos.get('c')!.y + H / 2];
    const lo = Math.min(...lineY), hi = Math.max(...lineY);
    const b = pos.get('b')!;
    // ...with room to spare, so the line doesn't graze its header.
    expect(b.y + H <= lo - 30 || b.y >= hi + 30).toBe(true);
  });
});

describe('boxes in the same column', () => {
  it('never overlap when their widths differ (a wider box beside the source is not on the line)', () => {
    const boxes = [
      { id: 'customers', width: 186, height: 84, group: 'combined' },
      { id: 'orders', width: 220, height: 84, group: 'combined' },
      { id: 'orders_with_customers', width: 220, height: 84, group: 'combined' },
    ];
    const pos = layoutLeftToRight(boxes, [
      { source: 'customers', target: 'orders_with_customers' },
      { source: 'orders', target: 'orders_with_customers' },
    ]);
    for (const a of boxes) for (const b of boxes) {
      if (a.id >= b.id) continue;
      const pa = pos.get(a.id)!, pb = pos.get(b.id)!;
      const overlap = pa.x < pb.x + b.width && pa.x + a.width > pb.x && pa.y < pb.y + b.height && pa.y + a.height > pb.y;
      expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
    }
  });
});

describe('many connections that skip columns', () => {
  // An agent that Claude built: 11 boxes, most of them read by two or three later ones.
  const edges = [
    'in>profile', 'in>category', 'in>escalation', 'category>broken', 'category>refund', 'category>question', 'profile>reply', 'category>reply', 'broken>reply', 'refund>reply', 'question>reply',
    'reply>reviewed', 'escalation>heads_up', 'profile>heads_up', 'category>heads_up', 'reviewed>heads_up', 'profile>decision', 'category>decision', 'escalation>decision', 'broken>decision', 'refund>decision', 'question>decision',
  ].map((e) => ({ source: e.split('>')[0], target: e.split('>')[1] }));
  const tall: Record<string, number> = { category: 218, escalation: 170, broken: 314 };
  const nodes = [...new Set(edges.flatMap((e) => [e.source, e.target]))].map((id) => ({ id, width: 190, height: tall[id] ?? 74, group: 'agent' }));

  it('never pull the boxes far apart', () => {
    const at = layoutLeftToRight(nodes, edges, undefined, 56);
    const height = Math.max(...nodes.map((n) => at.get(n.id)!.y + n.height)) - Math.min(...nodes.map((n) => at.get(n.id)!.y));
    expect(height).toBeLessThan(2 * nodes.reduce((sum, n) => sum + n.height, 0));
    for (const a of nodes) for (const b of nodes) {
      const [p, q] = [at.get(a.id)!, at.get(b.id)!];
      if (a.id < b.id && p.x === q.x) expect(p.y + a.height <= q.y || q.y + b.height <= p.y, `${a.id} covers ${b.id}`).toBe(true);
    }
  });
});

describe('groups that share nothing', () => {
  const nodes = Array.from({ length: 12 }, (_, g) => ['a', 'b', 'c'].map((n) => ({ id: `${g}${n}`, group: `g${g}`, width: 200, height: 90 }))).flat();
  const edges = Array.from({ length: 12 }, (_, g) => [{ source: `${g}a`, target: `${g}b` }, { source: `${g}b`, target: `${g}c` }]).flat().concat({ source: '0c', target: '1a' });
  const sizeOf = (at: Map<string, { x: number; y: number }>) => ({ w: Math.max(...[...at.values()].map((p) => p.x + 200)), h: Math.max(...[...at.values()].map((p) => p.y + 90)) });
  it('go side by side on a wide screen, so everything is drawn larger, and never overlap', () => {
    const tall = sizeOf(layoutLeftToRight(nodes, edges));
    const at = layoutLeftToRight(nodes, edges, undefined, undefined, 1.5);
    const wide = sizeOf(at);
    expect(Math.min(1.5 / wide.w, 1 / wide.h)).toBeGreaterThan(1.5 * Math.min(1.5 / tall.w, 1 / tall.h));
    expect(blocksOverlap(nodes.map((n) => ({ ...n, ...at.get(n.id)! })))).toBe(false);
    expect(at.get('1a')!.x, 'linked groups still run left to right').toBeGreaterThan(at.get('0c')!.x + 200);
  });
});
