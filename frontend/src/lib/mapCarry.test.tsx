// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCarriedOver, useCarry, type CarryOver } from './mapCarry';

const seen: CarryOver[] = [];
const picked = vi.fn();
// The map takes what is right of 100.
function Both() {
  const { carried, start, wasCarried } = useCarry<string>(picked);
  useCarriedOver((at) => { seen.push(at); return at.x > 100; });
  return <><button onPointerDown={(e) => start(e, 'join')} onClick={(e) => { if (!wasCarried(e)) picked('clicked'); }}>Join</button>{carried && <p>carrying {carried.what}</p>}</>;
}
const move = (type: string, x: number) => fireEvent(window, new MouseEvent(type, { clientX: x, clientY: 10, bubbles: true }));
beforeEach(() => { seen.length = 0; picked.mockClear(); render(<Both />); });
afterEach(cleanup);
const down = () => fireEvent(screen.getByRole('button'), new MouseEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true, button: 0 }));

it('a step carried onto the map is dropped there, once', () => {
  down(); move('pointermove', 60);
  expect(screen.getByText('carrying join')).toBeTruthy();
  move('pointermove', 200); move('pointerup', 200);
  expect(seen.map((s) => [s.x, s.done])).toEqual([[60, 'no'], [200, 'no'], [200, 'dropped']]);
  expect(picked.mock.calls).toEqual([['join']]);
  expect(screen.queryByText('carrying join')).toBeNull();
  move('pointermove', 210);
  expect(seen).toHaveLength(3);
});
it('let go beside the map, or with Escape, nothing is added', () => {
  down(); move('pointermove', 60); move('pointerup', 60);
  fireEvent.click(screen.getByRole('button'), { detail: 1 }); // the browser's click at the end of it
  down(); move('pointermove', 200); fireEvent.keyDown(window, { key: 'Escape' }); move('pointerup', 200);
  expect(picked).not.toHaveBeenCalled();
  expect(seen[seen.length - 1].done).toBe('left');
});
it('a plain click still picks it', () => {
  down(); move('pointerup', 11); fireEvent.click(screen.getByRole('button'), { detail: 1 });
  expect(picked.mock.calls).toEqual([['clicked']]);
  expect(seen).toEqual([]);
});
