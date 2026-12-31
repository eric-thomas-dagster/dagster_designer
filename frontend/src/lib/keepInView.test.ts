import { describe, expect, it } from 'vitest';
import { moveToShow } from './keepInView';

describe('moveToShow', () => {
  const box = { x: 100, y: 100, width: 150, height: 60 };
  it('leaves the map alone when the box is seen', () => expect(moveToShow(box, 600, 400)).toEqual({ x: 0, y: 0 }));
  it('moves left when a panel covers the right side', () => expect(moveToShow({ ...box, x: 580 }, 600, 400)).toEqual({ x: -154, y: 0 }));
  it('moves up when a panel covers the bottom', () => expect(moveToShow({ ...box, y: 390 }, 600, 400)).toEqual({ x: 0, y: -74 }));
  it('moves right and down when it is off the other side', () => expect(moveToShow({ ...box, x: -50, y: -10 }, 600, 400)).toEqual({ x: 74, y: 34 }));
  it('shows the start of a box that is too big', () => expect(moveToShow({ ...box, x: 100, width: 900 }, 600, 400)).toEqual({ x: -76, y: 0 }));
});
