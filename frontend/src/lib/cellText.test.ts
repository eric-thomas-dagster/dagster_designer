import { describe, expect, it } from 'vitest';
import { cellText, clock, hasMore, innerTable, isTimed } from './cellText';

const said = [
  { start_seconds: 0, end_seconds: 2.5, text: 'Hello', words: [{ word: 'Hello', start_seconds: 0, end_seconds: 1 }] },
  { start_seconds: 75.4, end_seconds: 80, text: 'and welcome', words: [] },
];

describe('cellText', () => {
  it('writes dates the way people do, and leaves other text alone', () => {
    expect(['2026-12-03T00:00:00.000', '2026-12-03T09:30:00', '2026-12-03 09:30:00.250', '2026-12-03T00:00:00Z', 'on 2026-12-03T00:00:00'].map(cellText))
      .toEqual(['2026-12-03', '2026-12-03 09:30:00', '2026-12-03 09:30:00.250', '2026-12-03T00:00:00Z', 'on 2026-12-03T00:00:00']);
  });
  it('never says [object Object]', () => {
    for (const v of [said, said[0], [[{ a: 1 }]], { a: { b: [{ c: 1 }] } }]) expect(cellText(v)).not.toContain('[object');
  });
  it('says how many there are, or what they are', () => {
    expect(cellText(said)).toBe('2 parts');
    expect(cellText([{ name: 'a' }])).toBe('1 item');
    expect(cellText(['red', 'blue'])).toBe('red, blue');
    expect(cellText({ city: 'Oslo', open: true })).toBe('city: Oslo, open: true');
    expect(cellText([])).toBe('');
    expect(cellText(0)).toBe('0');
    expect(cellText(null)).toBe('');
  });
  it('knows what can be opened', () => {
    expect(hasMore(said)).toBe(true);
    expect(hasMore([])).toBe(false);
    expect(hasMore('short')).toBe(false);
    expect(hasMore('long '.repeat(20))).toBe(true);
  });
  it('reads times and tables', () => {
    expect(isTimed(said)).toBe(true);
    expect(isTimed([{ text: 'x' }])).toBe(false);
    expect([clock(75.4), clock(5), clock(3671)]).toEqual(['1:15', '0:05', '1:01:11']);
    expect(innerTable([{ a: 1 }, { b: 2 }])?.columns).toEqual(['a', 'b']);
    expect(innerTable(['a'])).toBeNull();
  });
});
