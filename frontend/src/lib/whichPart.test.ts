import { describe, expect, it } from 'vitest';
import { canRunPart, partQuestion, parts } from './whichPart';

const daily = { type: 'DailyPartitionsDefinition', partition_keys: ['2026-12-26', '2026-12-27', '2026-12-28'], partition_count: 3 };

describe('partQuestion', () => {
  it('asks in the words the split goes by', () => {
    expect(partQuestion(daily)).toEqual({ title: 'Which day?', label: 'Day', calendar: true });
    expect(partQuestion({ type: 'monthly', partition_keys: ['2026-11-01'] }).title).toBe('Which month?');
    expect(partQuestion({ type: 'WeeklyPartitionsDefinition' }).title).toBe('Which week?');
    expect(partQuestion({ type: 'HourlyPartitionsDefinition' }).title).toBe('Which hour?');
    expect(partQuestion({ type: 'StaticPartitionsDefinition', partition_keys: ['us', 'eu'] })).toEqual({ title: 'Which part?', label: 'Part', calendar: false });
  });
  it('shows a list when days are not written as plain dates', () => {
    expect(partQuestion({ type: 'daily', partition_keys: ['28/12/2026'] }).calendar).toBe(false);
  });
});

describe('parts', () => {
  it('counts in the split\'s own words', () => {
    expect(parts(1, daily)).toBe('1 day');
    expect(parts(12, { type: 'static' })).toBe('12 parts');
  });
});

describe('canRunPart', () => {
  it('takes the days there are, and no others', () => {
    expect(canRunPart('2026-12-27', daily)).toBe(true);
    expect(canRunPart('2026-12-29', daily)).toBe(false);
    expect(canRunPart('', daily)).toBe(false);
  });
  it('takes a day in the middle of a list that was cut short', () => {
    const cut = { ...daily, partition_keys: ['2026-01-01', '2026-12-28'], partition_count: 362 };
    expect(canRunPart('2026-06-15', cut)).toBe(true);
    expect(canRunPart('2025-12-31', cut)).toBe(false);
  });
});
