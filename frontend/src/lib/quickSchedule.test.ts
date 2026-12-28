import { describe, expect, it } from 'vitest';
import { buildCron, describeWhen, isValidCron, type When } from './quickSchedule';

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
