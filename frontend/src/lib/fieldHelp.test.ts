import { describe, expect, it } from 'vitest';
import { optionLabel, splitHelp } from './fieldHelp';

describe('splitHelp', () => {
  it('leaves short text whole', () => {
    expect(splitHelp('Name of the table. Required.')).toEqual({ start: 'Name of the table. Required.', rest: '' });
  });
  it('keeps the first sentence of long text, and loses nothing', () => {
    const rest = 'More about it. '.repeat(20).trim();
    expect(splitHelp(`Column to read, e.g. orders. ${rest}`)).toEqual({ start: 'Column to read, e.g. orders.', rest });
  });
  it('cuts a very long first sentence between words', () => {
    const { start, rest } = splitHelp('word '.repeat(80));
    expect(start.length).toBeLessThanOrEqual(160);
    expect(`${start} ${rest}`).toBe('word '.repeat(80).trim());
  });
});

it('names options in plain words, or leaves them as they are', () => {
  expect(optionLabel('asset_shape', 'multi_asset')).toBe('A separate table for each');
  expect(optionLabel('write_mode', 'append')).toBe('append');
});
