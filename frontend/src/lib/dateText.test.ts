import { expect, it } from 'vitest';
import { looksLikeDate } from './dateText';

it('knows dates from text that only ends in a number', () => {
  for (const v of ['2026-01-05', '2026-01-05T10:00:00Z', '2026-01-05 10:00:00', '2026-01', '1/5/2026', '01/05/26', 'Jan 5, 2026', '5 January 2026', 'Mon, 05 Jan 2026 10:00:00 GMT', 'Mon Jan 05 2026'])
    expect(looksLikeDate(v), v).toBe(true);
  for (const v of ['Customer 0', 'Customer 1', 'Room 12', 'Order 2024', 'May', 'North', '1.2.3', '555-673-8822', '', 5, null])
    expect(looksLikeDate(v), String(v)).toBe(false);
});
