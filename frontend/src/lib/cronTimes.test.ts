import { describe, expect, it } from 'vitest';
import { cronTimes } from './cronTimes';

const at = (iso: string) => Date.parse(iso) / 1000;
const iso = (cron: string, zone: string | null, from: string, to: string) => cronTimes(cron, zone, at(from), at(to)).map((t) => new Date(t * 1000).toISOString().slice(0, 16));

describe('when a cron goes off', () => {
  it('counts in its own timezone, also across a clock change', () => {
    expect(iso('0 7 * * *', 'America/New_York', '2026-03-07T00:00Z', '2026-03-09T00:00Z')).toEqual(['2026-03-07T12:00', '2026-03-08T11:00']);
    expect(iso('30 6 * * *', 'Europe/Copenhagen', '2026-10-24T00:00Z', '2026-10-26T00:00Z')).toEqual(['2026-10-24T04:30', '2026-10-25T05:30']);
  });
  it('knows weekdays, steps, names and lists', () => {
    expect(iso('0 9 * * MON-FRI', 'UTC', '2026-12-25T00:00Z', '2026-12-29T00:00Z')).toEqual(['2026-12-25T09:00', '2026-12-28T09:00']);
    expect(iso('*/20 5 * * *', null, '2026-12-25T05:10Z', '2026-12-25T06:00Z')).toEqual(['2026-12-25T05:20', '2026-12-25T05:40']);
    expect(iso("['0 1 * * *', '0 3 * * 7']", 'UTC', '2026-12-26T00:00Z', '2026-12-28T00:00Z')).toEqual(['2026-12-26T01:00', '2026-12-27T01:00', '2026-12-27T03:00']);
    expect(iso('@monthly', 'UTC', '2026-11-15T00:00Z', '2027-01-02T00:00Z')).toEqual(['2026-12-01T00:00', '2027-01-01T00:00']);
  });
  it('takes either when a day of the month and a weekday are both given', () => {
    expect(iso('0 0 1 * 1', 'UTC', '2026-12-01T00:00Z', '2026-12-08T00:00Z')).toEqual(['2026-12-01T00:00', '2026-12-07T00:00']);
  });
  it('says nothing for what is not a cron', () => {
    expect(iso('whenever', 'UTC', '2026-12-01T00:00Z', '2026-12-08T00:00Z')).toEqual([]);
    expect(iso('99 0 * * *', 'UTC', '2026-12-01T00:00Z', '2026-12-08T00:00Z')).toEqual([]);
  });
});
