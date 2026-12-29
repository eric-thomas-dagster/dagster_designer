// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { Step } from '@/lib/agentFlow';
import { WhoDoesIt } from './WhoDoesIt';

afterEach(cleanup);
const first = { id: 'answer', op: 'claude_code', system_prompt: 'Build it.', allowed_tools: ['WebSearch', 'WebFetch', 'mcp__claude_ai_Gmail__search_threads'] } as unknown as Step;
let now: Step;
function Page() {
  const [step, setStep] = useState(first);
  now = step;
  return <><WhoDoesIt step={step} onChange={setStep} /><button onClick={() => setStep({ ...step, system_prompt: 'Build it well.' } as Step)}>edit</button></>;
}

it('goes to another AI and back to exactly what it was', () => {
  render(<Page />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'codex' } });
  expect(now.op).toBe('codex');
  expect(screen.getByRole('status').textContent).toContain('Gmail');
  fireEvent.click(screen.getByText('Change it back'));
  expect(now).toEqual(first);
});

it('keeps what was changed in between', () => {
  render(<Page />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'codex' } });
  fireEvent.click(screen.getByText('edit'));
  fireEvent.click(screen.getByText('Change it back'));
  expect(now).toMatchObject({ op: 'claude_code', system_prompt: 'Build it well.' });
});
