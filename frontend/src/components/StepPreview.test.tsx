// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { StepPreview } from './StepPreview';

afterEach(cleanup);

it('takes the room a short answer needs, up to the height that was dragged', () => {
  render(<StepPreview attributes={{ steps: [{ id: 'answer', op: 'llm_call', source: 'source' }] }} picked="answer" answers={{ answer: { state: 'done', text: 'Yes.' } }} missing={() => null} onClose={() => {}} />);
  const box = screen.getByRole('region', { name: 'Preview' });
  expect([box.style.height, box.style.maxHeight]).toEqual(['', '280px']);
  fireEvent.mouseDown(box.firstElementChild!, { clientY: 500 });
  fireEvent.mouseMove(window, { clientY: 400 });
  fireEvent.mouseUp(window);
  expect([box.style.height, box.style.maxHeight]).toEqual(['', '380px']);
});
