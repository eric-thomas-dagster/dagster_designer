import { describe, expect, it } from 'vitest';
import { columnsOf, howsFor, nameFor, questionOn, suggested } from './shareApp';

const data = [
  { order_id: 1001, ordered_on: '2026-12-14', customer: 'Maya', status: 'late', amount: 36.5, tags: ['a'] },
  { order_id: 1002, ordered_on: '2026-12-15T00:00:00', customer: 'Tomas', status: 'shipped', amount: 28, tags: ['b'] },
  { order_id: 1003, ordered_on: null, customer: 'Ana', status: 'late', amount: 72, tags: [] },
  { order_id: 1004, ordered_on: '2026-12-18', customer: 'Maya', status: 'shipped', amount: null, tags: ['a|b'] },
];
const columns = columnsOf({ data, columns: ['order_id', 'ordered_on', 'customer', 'status', 'amount', 'tags'] });
const col = (n: string) => columns.find((c) => c.name === n)!;

describe('what colleagues can choose', () => {
  it('knows days, numbers and lists', () => {
    expect(columns.map((c) => c.kind)).toEqual(['number', 'date', 'text', 'text', 'number', 'text']);
    expect(col('status').values).toEqual(['late', 'shipped']);
    expect(col('tags').values).toBeUndefined();
    expect(howsFor(col('ordered_on'))).toEqual(['between', 'contains']);
    expect(questionOn(col('amount'), 'is')).toMatchObject({ options: ['28', '36.5', '72'], numbers: true });
  });
  it('suggests a day range and lists that repeat', () => {
    expect(suggested(columns, data.length).map((q) => [q.column, q.how])).toEqual([['ordered_on', 'between'], ['status', 'is']]);
    expect(suggested(columnsOf({ data: [], columns: ['a'] }), 0)).toEqual([]);
  });
  it('gives it a free name', () => {
    expect(nameFor('Shop orders report!', [])).toBe('shop_orders_report');
    expect(nameFor('Shop orders', ['shop_orders_app'])).toBe('shop_orders_2');
    expect(nameFor('2026 café', [])).toBe('app_2026_cafe');
    expect(nameFor('注文', [])).toBe('app');
  });
});
