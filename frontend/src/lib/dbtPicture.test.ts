import { describe, expect, it } from 'vitest';
import { dbtName, dbtPicture } from './dbtPicture';

describe('the picture of a dbt project', () => {
  it('names things the way people do', () => {
    expect(dbtName('source.shop.raw.orders')).toEqual({ kind: 'source', title: 'orders', detail: 'Source raw' });
    expect(dbtName('model.shop.orders', { unique_id: 'model.shop.orders', resource_type: 'model', materialization: 'table', tests: [1] })).toEqual({ kind: 'model', title: 'orders', detail: 'Table, 1 test' });
    expect(dbtName('seed.shop.raw_orders').detail).toBe('Seed file');
    expect(dbtName('model.shop.best')).toEqual({ kind: 'model', title: 'best', detail: 'From shop' }); // another project's
  });
  it('puts what is read to the left, with sources that have no details', () => {
    const { boxes, lines } = dbtPicture([{ unique_id: 'model.s.b', depends_on_nodes: ['model.s.a', 'model.s.a'] }, { unique_id: 'model.s.a', depends_on_nodes: ['source.s.raw.t'] }]);
    const b = (id: string) => boxes.find((x) => x.id === id)!;
    expect(b('source.s.raw.t').x).toBeLessThan(b('model.s.a').x);
    expect(b('model.s.a').x).toBeLessThan(b('model.s.b').x);
    expect(b('source.s.raw.t')).toMatchObject({ before: false, after: true, model: undefined });
    expect(lines).toHaveLength(2);
  });
  it('draws a big project without a long wait', () => {
    const models = Array.from({ length: 1000 }, (_, i) => ({ unique_id: `model.s.m${i}`, depends_on_nodes: i < 50 ? [] : [`model.s.m${Math.floor(i / 3)}`, `model.s.m${Math.floor(i / 7)}`] }));
    const start = performance.now();
    const { boxes, lines } = dbtPicture(models);
    const took = performance.now() - start;
    expect(took).toBeLessThan(1000);
    const x = new Map(boxes.map((b) => [b.id, b.x]));
    expect(lines.every((l) => x.get(l.source)! < x.get(l.target)!)).toBe(true);
    expect(new Set(boxes.map((b) => `${b.x},${b.y}`)).size).toBe(1000);
  });
});
