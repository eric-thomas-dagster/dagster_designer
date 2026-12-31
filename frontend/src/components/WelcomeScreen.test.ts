import { describe, expect, it } from 'vitest';
import { projectNameFromAsk } from './WelcomeScreen';

describe('projectNameFromAsk', () => {
  it('names the project from the first meaningful words', () => {
    expect(projectNameFromAsk('Load a CSV of orders, total revenue by month', [])).toBe('CSV Orders');
    expect(projectNameFromAsk('I would like to pull my Shopify orders', [])).toBe('Shopify Orders');
    expect(projectNameFromAsk('Every morning read the new customer reviews in a spreadsheet, work out which ones are unhappy', [])).toBe('Customer Reviews Spreadsheet');
    expect(projectNameFromAsk('Every morning, read new customer reviews and draft replies for me to approve', [])).toBe('Customer Reviews');
    expect(projectNameFromAsk('Remove duplicate rows from a contacts file and fix the capitals', [])).toBe('Remove Duplicate Rows Contacts');
  });
  it('never collides with an existing project (any case)', () => {
    expect(projectNameFromAsk('pull shopify orders', ['Shopify Orders', 'shopify orders 2'])).toBe('Shopify Orders 3');
  });
  it('falls back when nothing meaningful is left', () => {
    expect(projectNameFromAsk('!!! ???', [])).toBe('AI project');
    expect(projectNameFromAsk('elimina los duplicados', [])).toBe('Elimina Los Duplicados');
  });
});
