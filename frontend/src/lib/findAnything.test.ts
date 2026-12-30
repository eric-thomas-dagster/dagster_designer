import { expect, it } from 'vitest';
import { find, grouped, type Findable } from './findAnything';

const f = (id: string, kind: Findable['kind'], name: string, more: Partial<Findable> = {}): Findable => ({ id, kind, name, go: () => {}, ...more });
const all = [
  f('1', 'page', 'Schedules & triggers', { about: 'What starts your orders' }), f('2', 'data', 'customer_orders'), f('3', 'data', 'orders', { also: ['order_id', 'euros'] }),
  f('4', 'data', 'customers', { also: ['customer_id', 'card_number'] }), f('5', 'agent', 'Order helper'), f('6', 'project', 'Café'),
];
const names = (typed: string) => find(all, typed).map((m) => m.name);

it('puts the exact name first, then names, then words next to it', () => {
  expect(names('orders')).toEqual(['orders', 'customer_orders', 'Schedules & triggers']);
});

it('finds a table by its column, and says which', () => {
  expect(find(all, 'card number').map((m) => [m.name, m.because])).toEqual([['customers', 'card_number']]);
  expect(find(all, 'customers')[0].because).toBeUndefined();
});

it('needs every word, in any order, and reads over accents and underscores', () => {
  expect(names('orders customer')).toEqual(['customer_orders']);
  expect(names('cafe')).toEqual(['Café']);
  expect(names('nothing')).toEqual([]);
  expect(names('  ')).toEqual([]);
});

it('keeps kinds together, the best first', () => {
  expect(grouped(find(all, 'order')).map((g) => [g.kind, g.items.length])).toEqual([['data', 2], ['agent', 1], ['page', 1]]);
});
