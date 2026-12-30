// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useEscape } from './useEscape';

afterEach(cleanup);
const Popup = ({ onClose, active }: { onClose: () => void; active?: boolean }) => { useEscape(onClose, active); return null; };
const esc = () => fireEvent.keyDown(document.body, { key: 'Escape' });

it('closes only the pop-up on top', () => {
  const under = vi.fn(); const over = vi.fn();
  const { rerender } = render(<><Popup onClose={under} /><Popup onClose={over} /></>);
  esc();
  expect([under.mock.calls.length, over.mock.calls.length]).toEqual([0, 1]);
  rerender(<><Popup onClose={under} /></>);
  esc();
  expect(under).toHaveBeenCalledTimes(1);
});

it('leaves Esc alone when it is off or something inside used it', () => {
  const close = vi.fn();
  render(<Popup onClose={close} active={false} />);
  esc();
  cleanup();
  render(<><Popup onClose={close} /><input onKeyDown={(e) => e.preventDefault()} /></>);
  fireEvent.keyDown(document.querySelector('input')!, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
});
