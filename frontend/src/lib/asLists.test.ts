import { expect, it } from 'vitest';
import { asLists } from '@/components/SimpleMarkdown';

it('makes a list of lines that start with a bullet character', () => {
  expect(asLists('• cold brew: 14\n• cappuccino: 26')).toBe('- cold brew: 14\n- cappuccino: 26');
  expect(asLists('Less sold:\n• one\n• two')).toBe('Less sold:\n\n- one\n- two');
  expect(asLists('Costs • extras\nplain')).toBe('Costs • extras\nplain');
});
