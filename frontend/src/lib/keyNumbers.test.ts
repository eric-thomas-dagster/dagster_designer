import { describe, expect, it } from 'vitest';
import { columnsFor, metricOf, numberFrom, numberProblem, tablesFor, type KeyNumber } from './keyNumbers';

const orders = { schema: 'main', name: 'orders', columns: [
  { name: 'euros', type: 'DECIMAL(10,2)', shown: true }, { name: 'quantity', type: 'INTEGER', shown: true }, { name: 'status', type: 'VARCHAR', shown: true },
  { name: 'card_number', type: 'VARCHAR', shown: false }, { name: 'order', type: 'INTEGER', shown: true }, { name: 'Order Date', type: 'DATE', shown: true },
] };
const revenue: KeyNumber = { name: 'Revenue', table: 'main.orders', how: 'sum', column: 'euros', where: { column: 'status', is: '=', value: "paid'" } };

describe('key numbers', () => {
  it('are saved as the sum they are, and say it in words', () => {
    expect(metricOf(revenue, [orders])).toEqual({
      name: 'Revenue', description: "Add up euros in orders, only where status is paid'.", kind: 'expression', table: 'main.orders', expression: 'SUM(euros)', filter: "status = 'paid'''", dimensions: ['quantity', 'status'],
    });
    expect(metricOf({ ...revenue, where: { column: 'quantity', is: '>=', value: ' 2 ' } }, [orders]).filter).toBe('quantity >= 2');
    // Text that looks like a number, and anything typed that isn't one, stays text.
    expect(metricOf({ ...revenue, where: { column: 'status', is: '=', value: '2' } }, [orders]).filter).toBe("status = '2'");
    expect(metricOf({ ...revenue, where: { column: 'quantity', is: '>', value: '1 OR 1=1' } }, [orders]).filter).toBe("quantity > '1 OR 1=1'");
  });
  it('open as they were saved', () => {
    const all: KeyNumber[] = [revenue, { ...revenue, how: 'avg', where: undefined }, { name: 'Orders', table: 'main.orders', how: 'count' }, { name: 'Kinds', table: 'main.orders', how: 'distinct', column: 'status' },
      { name: 'Net', table: 'main.orders', how: 'own', formula: 'SUM(euros) - SUM(quantity)' }, { ...revenue, where: { column: 'quantity', is: '<', value: '3' } }];
    for (const n of all) expect(numberFrom(metricOf(n, [orders]))).toEqual(Object.fromEntries(Object.entries(n).filter(([, v]) => v !== undefined)));
  });
  it('leave one that was written by hand as it is', () => {
    for (const m of [{ name: 'a', kind: 'query', sql: 'SELECT 1' }, { name: 'a', sql: 'SELECT 1' }, { ...metricOf(revenue, [orders]), owner: 'finance' }, { ...metricOf(revenue, [orders]), description: 'Without tax.' },
      { ...metricOf(revenue, [orders]), filter: "status = 'paid' AND euros > 2" }]) {
      const n = numberFrom(m);
      expect(n.byHand).toEqual(m);
      expect(metricOf(n, [orders])).toEqual(m);
      expect(numberProblem(n, [])).toBeNull();
    }
  });
  it('are made only from what an agent may read and a name that needs no quotes', () => {
    expect(columnsFor(orders).map((c) => c.name)).toEqual(['euros', 'quantity', 'status']);
    expect(tablesFor([orders, { ...orders, name: 'Order Lines' }])).toHaveLength(1);
  });
  it('say what is missing', () => {
    expect(numberProblem(revenue, [orders])).toBeNull();
    expect(numberProblem({ ...revenue, name: ' ' }, [orders])).toMatch(/name/);
    expect(numberProblem({ ...revenue, column: 'card_number' }, [orders])).toMatch(/column/);
    expect(numberProblem(revenue, [])).toMatch(/table/);
    expect(numberProblem({ ...revenue, where: { column: 'status', is: '=', value: '' } }, [orders])).toMatch(/which rows/);
    expect(numberProblem({ name: 'x', table: 'main.orders', how: 'own', formula: '' }, [orders])).toMatch(/formula/);
    expect(numberProblem(revenue, [orders], [revenue, { ...revenue, name: 'revenue' }])).toMatch(/two numbers/);
  });
});
