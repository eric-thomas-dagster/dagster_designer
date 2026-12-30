import { afterEach, expect, it, vi } from 'vitest';
import { startOfDay } from './startOfDay';

afterEach(() => { vi.unstubAllEnvs(); });

it('covers the whole picked day on the clock of this computer', () => {
  vi.stubEnv('TZ', 'America/New_York');
  expect(startOfDay('2026-01-05')).toBe(Date.UTC(2026, 0, 5, 5) / 1000);
  expect(startOfDay('2026-01-05', 1)).toBe(Date.UTC(2026, 0, 6, 5) / 1000);
  expect(startOfDay('2026-03-08', 1)! - startOfDay('2026-03-08')!).toBe(23 * 3600); // the clocks change
  expect(startOfDay('')).toBeNull();
});
