import { describe, expect, it } from 'vitest';
import { projectNameFromAsk } from './WelcomeScreen';

describe('projectNameFromAsk', () => {
  it('names the project from the first meaningful words', () => {
    expect(projectNameFromAsk('Load a CSV of orders, total revenue by month', [])).toBe('Load Csv Orders Total');
    expect(projectNameFromAsk('I would like to pull my Shopify orders', [])).toBe('Pull Shopify Orders');
  });
  it('never collides with an existing project (any case)', () => {
    expect(projectNameFromAsk('pull shopify orders', ['Pull Shopify Orders', 'pull shopify orders 2'])).toBe('Pull Shopify Orders 3');
  });
  it('falls back when nothing meaningful is left', () => {
    expect(projectNameFromAsk('!!! ???', [])).toBe('AI project');
    expect(projectNameFromAsk('elimina los duplicados', [])).toBe('Elimina Los Duplicados');
  });
});
