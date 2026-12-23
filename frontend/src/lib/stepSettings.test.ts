import { describe, expect, it } from 'vitest';
import { essentialSettings, firstSentence, settingsToSave } from './stepSettings';

const csv = {
  asset_name: { type: 'string', required: true }, file_path: { type: 'string', required: true },
  delimiter: { type: 'string', default: 'auto' }, dtype: { type: 'object' }, group_name: { type: 'string' },
  partition_type: { type: 'string' }, freshness_cron: { type: 'string' },
};

describe('essentialSettings', () => {
  it('shows what the step reads, not Dagster details', () => {
    expect(essentialSettings(csv, undefined, { asset_name: 'a', file_path: 'x.csv', group_name: 'g', partition_type: 'daily' })).toEqual(['file_path']);
  });
  it('adds simple settings the step already uses, in schema order', () => {
    expect(essentialSettings(csv, ['file_path'], { delimiter: ';', dtype: { id: 'str' } })).toEqual(['file_path', 'delimiter']);
  });
  it('stays short', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, { type: 'string' }]));
    expect(essentialSettings(many, Object.keys(many), {})).toHaveLength(6);
  });
  it('copes with no schema', () => expect(essentialSettings(undefined, undefined, {})).toEqual([]));
});

it('settingsToSave drops blanks that were never set, and keeps cleared ones', () => {
  expect(settingsToSave({ a: 'x', b: '', c: '' }, { b: 'old' })).toEqual({ a: 'x', b: '' });
});

it('firstSentence', () => {
  expect(firstSentence('Path to CSV file. Supports ${DATA_DIR}/file.csv')).toBe('Path to CSV file.');
  expect(firstSentence('File encoding')).toBe('File encoding');
  expect(firstSentence(undefined)).toBe('');
});
