import { describe, expect, it } from 'vitest';
import { buildAttributes, buildCron, describeWhen, isValidCron, splitByLocation, suggestName, type When } from './quickSchedule';

const when = (w: Partial<When>): When => ({ cadence: 'daily', time: '06:00', weekday: 1, cron: '', ...w });

describe('quickSchedule', () => {
  it('builds cron for each preset', () => {
    expect(buildCron(when({ cadence: 'hourly', time: '00:15' }))).toBe('15 * * * *');
    expect(buildCron(when({ cadence: 'daily', time: '06:30' }))).toBe('30 6 * * *');
    expect(buildCron(when({ cadence: 'weekdays', time: '18:00' }))).toBe('0 18 * * 1-5');
    expect(buildCron(when({ cadence: 'weekly', time: '09:05', weekday: 1 }))).toBe('5 9 * * 1');
    expect(buildCron(when({ cadence: 'custom', cron: '  0  2 * * * ' }))).toBe('0 2 * * *');
  });

  it('describes the schedule in plain words', () => {
    expect(describeWhen(when({ cadence: 'daily', time: '06:00' }))).toBe('Runs every day at 6:00 AM');
    expect(describeWhen(when({ cadence: 'weekdays', time: '13:30' }))).toBe('Runs Monday to Friday at 1:30 PM');
    expect(describeWhen(when({ cadence: 'weekly', time: '00:00', weekday: 0 }))).toBe('Runs every Sunday at 12:00 AM');
    expect(describeWhen(when({ cadence: 'hourly', time: '00:05' }))).toBe('Runs every hour at :05');
    expect(describeWhen(when({ cadence: 'custom', cron: 'nope' }))).toMatch(/five fields/);
  });

  it('validates cron', () => {
    expect(isValidCron('0 6 * * *')).toBe(true);
    expect(isValidCron('*/15 * * * 1-5')).toBe(true);
    expect(isValidCron('0 6 * *')).toBe(false);
  });

  it('suggests a name from the pick', () => {
    const w = when({ cadence: 'daily' });
    expect(suggestName([{ key: 'orders_clean', group: 'sales', location: 'a' }], w)).toBe('daily_orders_clean');
    expect(suggestName([{ key: 'a', group: 'Sales Data', location: 'x' }, { key: 'b', group: 'Sales Data', location: 'x' }], w)).toBe('daily_sales_data');
    expect(suggestName([{ key: 'a', group: 'g1', location: 'x' }, { key: 'b', group: 'g2', location: 'x' }], when({ cadence: 'weekdays' }))).toBe('weekday_2_assets');
  });

  it('splits a pick by code location', () => {
    const m = splitByLocation([
      { key: 'a', group: 'g', location: 'loc1' },
      { key: 'b', group: 'g', location: 'loc2' },
      { key: 'c', group: 'g', location: 'loc1' },
    ]);
    expect([...m.keys()]).toEqual(['loc1', 'loc2']);
    expect(m.get('loc1')!.map((a) => a.key)).toEqual(['a', 'c']);
  });

  it('builds cron_schedule attributes', () => {
    expect(buildAttributes({
      name: 'daily_sales',
      when: when({ cadence: 'daily', time: '06:00' }),
      assets: [{ key: 'x/orders', group: 'g', location: 'l' }],
      timezone: 'America/New_York',
      startNow: true,
    })).toEqual({
      schedule_name: 'daily_sales',
      cron_expression: '0 6 * * *',
      asset_keys: ['x/orders'],
      execution_timezone: 'America/New_York',
      default_status: 'RUNNING',
    });
  });
});

describe('whenOf', () => {
  it('reads back every choice the picker makes', async () => {
    const { whenOf } = await import('./quickSchedule');
    for (const cron of ['5 * * * *', '30 6 * * *', '0 7 * * 1-5', '15 18 * * 3', '*/10 * * * *', '0 6 1 * *', '0 * * * 1']) expect(buildCron(whenOf(cron))).toBe(cron);
    expect(whenOf('0 7 * * 1-5').cadence).toBe('weekdays');
    expect(whenOf('0 6 1 * *').cadence).toBe('custom');
    expect(whenOf('').cadence).toBe('custom');
  });
});
