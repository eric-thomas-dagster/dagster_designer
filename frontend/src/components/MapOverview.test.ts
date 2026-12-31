import { describe, expect, it } from 'vitest';
import { partlyHidden } from './MapOverview';

const map = (width: number, x: number) => ({ width, height: 600, transform: [0, 0, 1], nodeInternals: new Map([['a', { id: 'a', position: { x, y: 50 }, width: 200, height: 90 }]]) }) as any;

describe('the overview of the map', () => {
  it('is there only when something is out of sight and there is room for it', () => {
    expect(partlyHidden(map(1200, 100))).toBe(false);
    expect(partlyHidden(map(1200, 1100))).toBe(true);
    expect(partlyHidden(map(700, 1100))).toBe(false);
  });
});
