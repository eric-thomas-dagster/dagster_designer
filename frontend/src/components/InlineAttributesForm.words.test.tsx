// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { InlineAttributesForm } from './InlineAttributesForm';

vi.mock('./ConnectionField', () => ({ ConnectionField: ({ value }: { value: string }) => <div>picker: {value}</div> }));
afterEach(cleanup);

describe('the settings beside the map', () => {
  it('have the words of the full form, room for a query, and a list of connections', () => {
    render(<InlineAttributesForm friendly onChange={() => {}} values={{ query: 'SELECT 1', resource_key: 'shop_db', parse_dates: ['day'] }}
      properties={{ query: { type: 'string', description: 'SQL query' }, resource_key: { type: 'string', description: 'Name (resource_key) of the connection' }, parse_dates: { type: 'array', description: 'Columns to parse as dates' } }} />);
    expect(screen.getByText('Columns with dates')).toBeTruthy();
    expect(screen.getByText('picker: shop_db')).toBeTruthy();
    expect((screen.getByRole('textbox', { name: /query/i }) as HTMLTextAreaElement).tagName).toBe('TEXTAREA');
  });
});
