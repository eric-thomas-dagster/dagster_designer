import { describe, expect, it } from 'vitest';
import { layoutLeftToRight, DEFAULT_NODE_W, DEFAULT_NODE_H } from './graphLayout';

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
