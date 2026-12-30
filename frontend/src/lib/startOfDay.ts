/** When a picked day (YYYY-MM-DD) starts on this computer's clock, in seconds. `new Date('2026-01-05')` would be midnight in London. `daysLater` 1: when it ends. */
export function startOfDay(day: string, daysLater = 0): number | null {
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d + daysLater).getTime() / 1000;
}
